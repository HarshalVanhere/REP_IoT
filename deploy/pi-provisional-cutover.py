#!/usr/bin/env python3
"""Two-phase Pi provisional cutover. No production readiness or machine resume."""
import datetime, hashlib, json, os, re, shutil, stat, subprocess, sys, tarfile, tempfile, zipfile
from pathlib import Path

BASE = Path('/home/rep')
BACKEND = BASE / 'REP_IoT/backend'
BACKUPS = BASE / 'rep-iot-backup-20261202-mRfhUt'
WORK = BASE / 'rep-iot-provisional-cutover'
ZIP = BASE / 'v2-provisional-delivery.zip'
ZIP_HASH = 'ae15cbc57db032dfc4f3641fc3d0882653f2a1affed6471587a2729b7604d72c'
BIN_HASH = '80e4e755c5891a17b020fc5e07551c1e1b9cba4a0071643d6a6dcf91c08bb729'
ESPTOOL = BASE / 'rep-esp32-tools/bin/python'
SERVICE = 'cnc-backend.service'

def digest(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for b in iter(lambda: f.read(1024 * 1024), b''): h.update(b)
    return h.hexdigest()

def run(args, **kwargs):
    return subprocess.run(args, check=True, timeout=360, **kwargs)

def stop(message):
    raise SystemExit('STOP: ' + message)

def check_stage():
    if not ZIP.is_file() or digest(ZIP) != ZIP_HASH: stop('package missing or SHA-256 differs')
    if not ESPTOOL.is_file(): stop('ESP32 tool is missing')
    env = (BACKEND / '.env').read_text(encoding='utf-8')
    def setting(key):
        values = re.findall(r'^\s*' + re.escape(key) + r'\s*=\s*(.*?)\s*$', env, re.M)
        if len(values) != 1: stop('missing or duplicate setting: ' + key)
        return values[0].strip('"\'')
    for key, expected in {'NODE_ENV':'production', 'IS_EDGE_GATEWAY':'true', 'DB_HOST':'localhost',
                          'DB_NAME':'cnc_dashboard', 'PULSE_V2_PRODUCTION_ENABLE':'false',
                          'PULSE_V2_SIMULATED_TRUST':'false', 'PULSE_V2_ARCHIVE_TEST':'false'}.items():
        if setting(key) != expected: stop('unexpected setting: ' + key)
    if not setting('SYNC_API_KEY'): stop('sync key is missing')
    return env

def extract():
    target = WORK / 'package'
    target.mkdir(mode=0o700)
    with zipfile.ZipFile(ZIP) as z:
        for entry in z.infolist():
            name = entry.filename.replace('\\', '/')
            p = Path(name)
            if p.is_absolute() or '..' in p.parts: stop('unsafe package entry')
            destination = target / p
            if entry.is_dir() or name.endswith('/'):
                destination.mkdir(parents=True, exist_ok=True)
            else:
                destination.parent.mkdir(parents=True, exist_ok=True)
                with z.open(entry) as source, open(destination, 'xb') as output:
                    shutil.copyfileobj(source, output)
    lines = (target / 'sha256-manifest.txt').read_text(encoding='utf-8-sig').splitlines()
    if len(lines) < 45: stop('package manifest is incomplete')
    for line in lines:
        match = re.fullmatch(r'([a-f0-9]{64})  (.+)', line)
        if not match: stop('invalid manifest line')
        file = (target / match.group(2).replace('\\','/')).resolve()
        if not file.is_relative_to(target.resolve()) or not file.is_file() or digest(file) != match.group(1): stop('package file mismatch')
    if digest(target / 'firmware/esp32_cnc_monitor.ino.bin') != BIN_HASH: stop('firmware hash mismatch')

def prepare():
    check_stage()
    if WORK.exists(): stop('cutover directory already exists; do not retry blindly')
    if subprocess.run(['systemctl','is-active','--quiet',SERVICE]).returncode != 0: stop('Pi backend is not active')
    if subprocess.run(['pgrep','-f','[p]i_archival_acceptance_test.mjs'],stdout=subprocess.DEVNULL).returncode == 0: stop('archival receiver is still running')
    WORK.mkdir(mode=0o700); extract()
    run(['sudo','systemctl','stop',SERVICE])
    if subprocess.run(['systemctl','is-active','--quiet',SERVICE]).returncode == 0: stop('backend did not stop')
    if not shutil.which('fuser'): stop('cannot verify whether serial port is in use')
    if subprocess.run(['fuser','/dev/ttyUSB0'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL).returncode == 0: stop('serial port is still in use')
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
    folder = BACKUPS / ('pi-provisional-' + stamp); folder.mkdir(mode=0o700)
    try:
        with tarfile.open(folder/'backend-before.tar.gz','x:gz') as tar: tar.add(BACKEND,arcname='backend')
        with tarfile.open(folder/'backend-before.tar.gz','r:gz') as tar: tar.getmembers()
        js = r'''const fs=require('fs'),{spawnSync}=require('child_process');require('dotenv').config();const e=process.env;if(e.DB_HOST!=='localhost'||e.DB_NAME!=='cnc_dashboard')throw Error('database mismatch');const f=process.argv[1],fd=fs.openSync(f+'.partial','wx',0o600);const r=spawnSync('mariadb-dump',['--no-defaults','--protocol=tcp','--host=127.0.0.1','--port='+(e.DB_PORT||3306),'--user='+e.DB_USER,'--single-transaction','--quick','--routines','--events','--triggers','--databases',e.DB_NAME],{env:{...e,MYSQL_PWD:e.DB_PASSWORD},stdio:['ignore',fd,'pipe'],timeout:120000});fs.fsyncSync(fd);fs.closeSync(fd);if(r.error||r.status!==0||/\b(error|failed|denied)\b/i.test(r.stderr.toString()))throw Error('database dump failed');fs.renameSync(f+'.partial',f);'''
        run(['node','-e',js,str(folder/'cnc_dashboard-before.sql')],cwd=BACKEND)
        identify = run([str(ESPTOOL),'-m','esptool','--chip','esp32','--port','/dev/ttyUSB0','--after','no-reset','flash-id'],capture_output=True,text=True)
        if '8c:94:df:90:0a:88' not in identify.stdout.lower() or not re.search(r'detected flash size:\s*4\s*mb',identify.stdout,re.I): stop('unexpected ESP32 identity or flash size')
        journal = folder/'esp32-journal-before.bin'
        run([str(ESPTOOL),'-m','esptool','--chip','esp32','--port','/dev/ttyUSB0','--after','no-reset',
             'read-flash','0x290000','0x160000',str(journal)+'.partial'])
        partial = Path(str(journal)+'.partial')
        if not partial.is_file() or partial.stat().st_size != 0x160000: stop('journal read incomplete; partial preserved')
        partial.rename(journal)
        files = ['backend-before.tar.gz','cnc_dashboard-before.sql','esp32-journal-before.bin']
        hashes = {x:digest(folder/x) for x in files}
        state = {'backupDir':str(folder),'hashes':hashes}
        with open(WORK/'state.json','x',encoding='utf-8') as f:
            json.dump(state,f,indent=2);f.flush();os.fsync(f.fileno())
        print('BACKUP_DIR',folder,flush=True)
        for name,h in hashes.items(): print('SHA256',name,h,flush=True)
        print('Backups complete. ESP32 remains in bootloader and is not capturing events. Copy and verify backups on central PC, then run install.',flush=True)
    except BaseException:
        print('Cutover stopped. Backend may be stopped and ESP32 may be in bootloader. Preserve all partial files; do not rerun blindly.',file=sys.stderr)
        raise

def install():
    if len(sys.argv) != 5: stop('usage: install <backend-sha256> <database-sha256> <journal-sha256> from verified off-Pi copies')
    check_stage()
    state=json.loads((WORK/'state.json').read_text(encoding='utf-8')); folder=Path(state['backupDir'])
    if not folder.resolve().is_relative_to(BACKUPS.resolve()): stop('invalid backup directory')
    names=['backend-before.tar.gz','cnc_dashboard-before.sql','esp32-journal-before.bin']
    for name,external in zip(names,sys.argv[2:]):
        if not re.fullmatch('[0-9a-fA-F]{64}',external) or digest(folder/name)!=external.lower() or state['hashes'][name]!=external.lower(): stop('backup hash mismatch: '+name)
    if subprocess.run(['systemctl','is-active','--quiet',SERVICE]).returncode == 0: stop('backend must be stopped')
    firmware=WORK/'package/firmware/esp32_cnc_monitor.ino.bin'
    if digest(firmware)!=BIN_HASH: stop('firmware hash mismatch')
    run([str(ESPTOOL),'-m','esptool','--chip','esp32','--port','/dev/ttyUSB0','--after','hard-reset',
         'write-flash','--flash-mode','keep','--flash-freq','keep','--flash-size','keep','0x10000',str(firmware)])
    source=BACKEND/'src';old=folder/'src-before';new=BACKEND/'src-provisional-new'
    if old.exists() or new.exists(): stop('source staging path already exists; inspect before retry')
    shutil.copytree(WORK/'package/backend/src',new,symlinks=True)
    os.rename(source,old);os.rename(new,source)
    envpath=BACKEND/'.env'; original=envpath.read_text(encoding='utf-8')
    content=re.sub(r'^\s*PULSE_V2_EVENT_INGEST_ENABLE\s*=.*(?:\r?\n|$)','',original,flags=re.M)+'\nPULSE_V2_EVENT_INGEST_ENABLE=true\n'
    fd,tmp=tempfile.mkstemp(prefix='.env-provisional-',dir=BACKEND);os.fchmod(fd,stat.S_IMODE(envpath.stat().st_mode))
    with os.fdopen(fd,'w',encoding='utf-8') as f:f.write(content);f.flush();os.fsync(f.fileno())
    os.replace(tmp,envpath)
    run(['sudo','systemctl','start',SERVICE])
    if subprocess.run(['systemctl','is-active','--quiet',SERVICE]).returncode != 0: stop('backend did not start; preserve backups')
    print('Pi backend started with provisional ingestion enabled; production activation remains disabled. Verify live logs and central provisional count.')

if __name__ == '__main__':
    os.umask(0o077)
    if os.geteuid() == 0: stop('run as rep, not root; sudo is requested only for service control')
    if len(sys.argv)<2 or sys.argv[1] not in ('prepare','install'): stop('usage: prepare OR install <three verified backup hashes>')
    if sys.argv[1]=='prepare': prepare()
    else: install()
