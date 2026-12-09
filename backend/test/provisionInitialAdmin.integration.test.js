import test from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

test('new station schema-only setup and explicit first administrator', {
  skip: process.env.REP_IOT_HANDOVER_TEST_PORT !== '49663', timeout: 30000
}, async () => {
  const root = await mysql.createConnection({host:'127.0.0.1',port:49663,user:'root',password:''});
  const [[server]] = await root.query('SELECT @@datadir AS dataDir, @@port AS port');
  assert.equal(server.port,49663);
  assert.match(server.dataDir.replaceAll('\\','/'), /\/build-check\/handover-restore-20261209\/$/i);
  const suffix=randomBytes(5).toString('hex'), db='handover_'+suffix, user='handover_'+suffix;
  const password=randomBytes(24).toString('hex'), operatorPassword=randomBytes(24).toString('hex');
  const temp=await mkdtemp(join(tmpdir(),'rep-handover-'));
  try {
    await root.query('CREATE DATABASE ??',[db]);
    await root.query('CREATE USER ?@\'localhost\' IDENTIFIED BY ?',[user,password]);
    await root.query('GRANT ALL ON ??.* TO ?@\'localhost\'',[db,user]);
    const env={...process.env,NODE_ENV:'production',DB_HOST:'127.0.0.1',DB_PORT:'49663',DB_NAME:db,DB_USER:user,DB_PASSWORD:password,DB_SSL:'false'};
    const setup=spawnSync(process.execPath,[fileURLToPath(new URL('../src/config/db-setup.js',import.meta.url)),'--schema-only'],{env,encoding:'utf8'});
    assert.equal(setup.status,0,setup.stderr);
    for(const table of ['users','machines','status_logs']) {
      const [[row]]=await root.query('SELECT COUNT(*) AS n FROM ??.??',[db,table]);assert.equal(row.n,0);
    }
    const envPath=join(temp,'station.env');
    await writeFile(envPath,['DB_HOST=127.0.0.1','DB_PORT=49663','DB_NAME='+db,'DB_USER='+user,'DB_PASSWORD='+password].join('\n'),{mode:0o600});
    const args=[fileURLToPath(new URL('../../deploy/provision-initial-admin.mjs',import.meta.url)),envPath,'QA_ADMIN','Test administrator'];
    const provision=spawnSync(process.execPath,args,{input:operatorPassword,encoding:'utf8'});
    assert.equal(provision.status,0,provision.stderr);
    assert.equal((provision.stdout+provision.stderr).includes(operatorPassword),false);
    const [rows]=await root.query('SELECT loginId,role,password_hash FROM ??.users',[db]);
    assert.equal(rows.length,1);assert.equal(rows[0].role,'Admin');
    assert.equal(await bcrypt.compare(operatorPassword,rows[0].password_hash),true);
    const again=spawnSync(process.execPath,args,{input:randomBytes(24).toString('hex'),encoding:'utf8'});
    assert.notEqual(again.status,0);
    const [[unchanged]]=await root.query('SELECT password_hash FROM ??.users',[db]);assert.equal(unchanged.password_hash,rows[0].password_hash);
  } finally {
    await root.query('DROP DATABASE IF EXISTS ??',[db]);
    await root.query('DROP USER IF EXISTS ?@\'localhost\'',[user]);
    await root.end();await rm(temp,{recursive:true,force:true});
  }
});
