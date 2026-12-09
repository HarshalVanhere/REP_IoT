// Local Windows central snapshot. No credential is written to argv or stdout.
const fs=require('fs'),path=require('path'),{createRequire}=require('module'),{spawn}=require('child_process'),{createHash}=require('crypto');
const [backend,out,dump]=process.argv.slice(2);
if(!backend||!out||!dump||![backend,out,dump].every(path.isAbsolute))throw Error('Absolute backend, output and mysqldump paths required');
const local=createRequire(path.join(backend,'package.json'));
const env=local('dotenv').parse(fs.readFileSync(path.join(backend,'.env')));
if(!['localhost','127.0.0.1'].includes(env.DB_HOST)||!/^[A-Za-z0-9_]+$/.test(env.DB_NAME)||!env.DB_PASSWORD)throw Error('Expected configured local database');
function command(args,output){return new Promise((resolve,reject)=>{
 const child=spawn(dump,args,{env:{...process.env,MYSQL_PWD:env.DB_PASSWORD},stdio:['ignore',output||'pipe','pipe'],windowsHide:true});
 let text='',err='';if(!output)child.stdout.on('data',b=>text+=b);child.stderr.on('data',b=>err+=b);
 const timer=setTimeout(()=>child.kill(),180000);child.on('error',e=>{clearTimeout(timer);reject(e);});
 child.on('close',code=>{clearTimeout(timer);resolve({code,text,err});});
});}
(async()=>{
 const c=await local('mysql2/promise').createConnection({host:env.DB_HOST,port:Number(env.DB_PORT||3306),user:env.DB_USER,password:env.DB_PASSWORD,database:env.DB_NAME});
 try{
  const [tables]=await c.query("SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_TYPE='BASE TABLE'",[env.DB_NAME]);
  if(!tables.length||tables.some(t=>t.ENGINE!=='InnoDB'))throw Error('Consistent snapshot requires nonempty InnoDB schema');
  const help=await command(['--no-defaults','--help']);if(help.code!==0)throw Error('mysqldump help failed');
  const skipMasking=help.text.includes('--masking-policies');
  // MySQL 26.10 dumps global masking policies by default. Exclude them only
  // after checking every visible application table and stored definition.
  if(skipMasking){
   for(const t of tables){const [r]=await c.query('SHOW CREATE TABLE ??',[t.TABLE_NAME]);const ddl=r[0]['Create Table'];if(!ddl||/mask/i.test(ddl))throw Error('Masking dependency or unreadable table definition; administrator backup required');}
   for(const [table,column] of [['VIEWS','VIEW_DEFINITION'],['ROUTINES','ROUTINE_DEFINITION'],['TRIGGERS','ACTION_STATEMENT'],['EVENTS','EVENT_DEFINITION']]){
    const schemaColumn=table==='ROUTINES'?'ROUTINE_SCHEMA':table==='TRIGGERS'?'TRIGGER_SCHEMA':table==='EVENTS'?'EVENT_SCHEMA':'TABLE_SCHEMA';
    const [definitions]=await c.query(`SELECT ${column} AS body FROM information_schema.${table} WHERE ${schemaColumn}=?`,[env.DB_NAME]);
    if(definitions.some(r=>!r.body||/mask/i.test(r.body)))throw Error('Masking dependency or unreadable stored definition; administrator backup required');
   }
  }
  fs.mkdirSync(out,{recursive:true});
  const partial=path.join(out,env.DB_NAME+'.sql.partial'),final=path.join(out,env.DB_NAME+'.sql');
  if(fs.existsSync(final))throw Error('Snapshot already exists; retain it and use a new directory');
  const fd=fs.openSync(partial,'wx',0o600);
  const args=['--no-defaults','--protocol=tcp','--host=127.0.0.1','--port='+String(env.DB_PORT||3306),'--user='+env.DB_USER,'--single-transaction','--quick','--routines','--events','--triggers','--no-tablespaces','--set-gtid-purged=OFF'];
  if(skipMasking)args.push('--skip-masking-policies');args.push('--databases',env.DB_NAME);
  let result;try{result=await command(args,fd);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
  if(result.code!==0||/error|failed|denied/i.test(result.err)||!fs.statSync(partial).size)throw Error('Snapshot incomplete; partial retained. Use administrator diagnostics; no deployment performed.');
  fs.renameSync(partial,final);
  const configuration=[];
  for(const name of ['PULSE_V2_ACCEPTANCE_DIR','PULSE_V2_ACCEPTANCE_PUBLIC_KEY','PULSE_CLOCK_INCIDENT_SPOOL_DIR','FLEET_PROFILE_DIR']){
   const source=env[name];if(!source)continue;
   if(!path.isAbsolute(source))throw Error('Configured recovery path is not absolute: '+name);
   if(!fs.existsSync(source)){configuration.push({name,source,existed:false});continue;}
   const destination=path.join(out,'protected-config',name);fs.mkdirSync(path.dirname(destination),{recursive:true});
   fs.cpSync(source,destination,{recursive:true,errorOnExist:true,force:false});configuration.push({name,source,backup:destination});
  }
  fs.writeFileSync(path.join(out,'configuration-paths.json'),JSON.stringify(configuration,null,2));
  const sha256=createHash('sha256').update(fs.readFileSync(final)).digest('hex');
  const receipt={file:final,sha256,bytes:fs.statSync(final).size,tables:tables.length,maskingPoliciesExcluded:skipMasking,restoreTested:false};
  fs.writeFileSync(path.join(out,'database.json'),JSON.stringify(receipt,null,2));console.log(JSON.stringify(receipt));
 }finally{await c.end();}
})().catch(e=>{console.error(e.message);process.exitCode=1;});
