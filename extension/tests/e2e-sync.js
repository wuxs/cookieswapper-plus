/**
 * 云同步 —— 端到端验证（需要真实跑着 Go 后端）。
 *
 * 与其它 E2E 不同，这个文件**依赖外部服务**：它会真的把密文推到
 * 后端并拉回来，以验证「另一台设备」能拿到可用的登录态。
 * 没有可用后端时跳过，不算失败。
 *
 * 进入独立的 DeadDrop 仓库并启动测试服务
 *   go run . -addr 127.0.0.1:18787 -db /tmp/cws-e2e.db
 * 跑测试：
 *   SYNC_BASE=http://127.0.0.1:18787 PLAYWRIGHT_PATH=... CHROME_PATH=... node tests/e2e-sync.js
 *
 * 每个「设备」用独立的浏览器配置目录启动，相当于不同电脑。
 */
'use strict';
const path=require('path'),os=require('os'),fs=require('fs');
const playwright=require(process.env.PLAYWRIGHT_PATH);
// 从文件位置推导扩展目录，不写死绝对路径 —— 写死的话仓库一改名/换机器就废了
const EXT=path.resolve(__dirname,'..');
const BASE=process.env.SYNC_BASE||'http://127.0.0.1:18787';

async function boot(name){
  const D=fs.mkdtempSync(path.join(os.tmpdir(),'cws-sync-'+name+'-'));
  const ctx=await playwright.chromium.launchPersistentContext(D,{headless:true,
    executablePath:process.env.CHROME_PATH,
    args:[`--disable-extensions-except=${EXT}`,`--load-extension=${EXT}`,'--no-sandbox']});
  let sw=ctx.serviceWorkers()[0]||await ctx.waitForEvent('serviceworker',{timeout:20000});
  for(let i=0;i<300;i++){ if(await sw.evaluate(()=>typeof handleSyncNow==='function').catch(()=>false)) break; await new Promise(r=>setTimeout(r,5)); }
  return {ctx,sw,ev:(e)=>sw.evaluate(new Function('return (async()=>{'+e+'})()'))};
}

// 后端不可达就跳过：这个文件测的是同步全链路，没有后端测不了。
// 用一个快速探测决定，避免每个用例都等超时。
async function backendAlive() {
  try {
    const res = await fetch(BASE + '/healthz');
    return res.ok;
  } catch (err) {
    return false;
  }
}

(async()=>{
  if (!await backendAlive()) {
    console.log('跳过同步 E2E：后端 ' + BASE + ' 不可达。');
    console.log('  在 DeadDrop 仓库中运行 go run . -addr 127.0.0.1:18787 -db /tmp/cws-e2e.db');
    process.exit(0);
  }
  const CRED='e2e-test-credential-'+Date.now();
  const results=[];
  const ck=(n,ok,d)=>{results.push({n,ok,d});console.log(`${ok?'✅':'❌'} ${n}${d?'  → '+d:''}`)};

  // ── 设备 A ──
  const A=await boot('a');
  await A.ev(`await handleSetSyncConfig({url:${JSON.stringify(BASE)},enabled:true,name:'e2e'}); return true;`);
  const credA=await A.ev(`return await handleSetSyncCredential({credential:${JSON.stringify(CRED)}});`);
  ck('设备A 设置凭据', credA.hasCredential && credA.spaceId.length===64, 'spaceId='+credA.spaceId.slice(0,12)+'…');

  // 造两个账号（一个有登录态、一个占位）
  await A.ev(`
    const now=Date.now();
    const a=CookieSwapperCore.createProfile({site:'example.com',email:'shared@x.com',now,
      cookies:[{name:'__Secure-session-token',domain:'example.com',path:'/',value:'TOKEN-A',secure:true}]});
    const b=CookieSwapperCore.buildPlaceholderProfiles(['only-a@x.com'],'example.com',now)[0];
    await mutateState(st=>{ st.bySite['example.com']=[a,b]; });
    return true;`);

  const push=await A.ev(`return await handleSyncNow();`);
  ck('设备A 首次同步成功', push.ok===true, JSON.stringify(push));

  // ── 设备 B（独立浏览器配置 = 相当于另一台电脑）──
  const B=await boot('b');
  await B.ev(`await handleSetSyncConfig({url:${JSON.stringify(BASE)},enabled:true,name:'e2e'}); return true;`);
  await B.ev(`await handleSetSyncCredential({credential:${JSON.stringify(CRED)}}); return true;`);

  const beforeB=await B.ev(`const s=await readState(); return Object.keys(s.bySite).length;`);
  ck('设备B 同步前本地是空的', beforeB===0, 'bySite 键数='+beforeB);

  const remoteStats=await B.ev("return await handleGetSiteStats({source:'cloud'});");
  const localStats=await B.ev("return await handleGetSiteStats({source:'local'});");
  ck('未同步的设备可只读查看云端站点、账号、Cookie 和占位账号数量',
    remoteStats.ok && remoteStats.stats.sites.length===1 &&
    remoteStats.stats.sites[0].site==='example.com' && remoteStats.stats.totals.accounts===2 &&
    remoteStats.stats.totals.withCookies===1 && remoteStats.stats.totals.cookies===1);
  ck('云端统计不合并本机数据，不暴露邮箱或 Cookie 内容',
    localStats.stats.sites.length===0 && !/TOKEN-A|@x.com/.test(JSON.stringify(remoteStats)));

  const pull=await B.ev(`return await handleSyncNow();`);
  ck('设备B 拉取同步成功', pull.ok===true, JSON.stringify(pull));
  ck('查看云端统计没有产生额外的上传版本', pull.version===push.version+1);

  const gotB=await B.ev(`
    const s=await readState();
    const list=s.bySite['example.com']||[];
    return list.map(p=>({email:p.accountEmail,cookies:p.cookies.length}));`);
  ck('设备B 拿到了两个账号', gotB.length===2, JSON.stringify(gotB));
  const shared=gotB.find(p=>p.email==='shared@x.com');
  ck('设备B 拿到了可用的登录态(cookie 被解密)', shared && shared.cookies===1, JSON.stringify(shared));

  // ── 错误凭据必须解不开 ──
  // 换个凭据 = 落到**另一个空间**（这正是「凭据即通行证」的语义）。
  // 要验证的是：它拿不到原空间的数据，而不是把对方的数据弄坏。
  const C=await boot('c');
  await C.ev(`await handleSetSyncConfig({url:${JSON.stringify(BASE)},enabled:true,name:'e2e'}); return true;`);
  const otherCred=await C.ev(`return await handleSetSyncCredential({credential:'a-different-credential'});`);
  const otherSpace=await C.ev(`return await handleSyncNow();`);
  const gotC=await C.ev(`const s=await readState(); return Object.keys(s.bySite).length;`);
  ck('不同凭据落到不同空间，拿不到对方数据',
     otherSpace.ok===true && gotC===0,
     '自己的空间='+otherCred.spaceId.slice(0,8)+'… 拉到账号数='+gotC);

  // 原空间的数据必须完好无损
  const intact=await A.ev(`return await handleSyncNow();`);
  const stillThere=await A.ev(`
    const s=await readState();
    return (s.bySite['example.com']||[]).map(p=>p.accountEmail);`);
  ck('另一个凭据的写入不影响原空间', stillThere.length===2, JSON.stringify(stillThere));

  // ── 网络不可达不能影响本地 ──
  const D=await boot('d');
  await D.ev(`await handleSetSyncConfig({url:'http://127.0.0.1:1/nope',enabled:true}); return true;`);
  await D.ev(`await handleSetSyncCredential({credential:${JSON.stringify(CRED)}}); return true;`);
  // 起一个真实标签页，否则 handleSaveProfile 会因「当前页面不支持」而失败
  const page=await D.ctx.newPage();
  await page.goto(BASE+'/healthz',{waitUntil:'domcontentloaded'});
  const saved=await D.ev(`
    const p=CookieSwapperCore.createProfile({site:'127.0.0.1',email:'offline@x.com',
      cookies:[{name:'s',domain:'127.0.0.1',path:'/',value:'v'}]});
    const s=await readState(); s.bySite['127.0.0.1']=[p]; await writeState(s);
    return await handleSaveProfile({label:'',mode:'keep'});`);
  ck('同步服务器不可达时，本地保存依然成功', saved.ok===true, 'ok='+saved.ok+' err='+(saved.error||''));

  await A.ctx.close(); await B.ctx.close(); await C.ctx.close(); await D.ctx.close();

  const passed = results.filter(r => r.ok).length;
  console.log(`\n──────── ${passed}/${results.length} 通过 ────────`);
  for (const f of results.filter(r => !r.ok)) console.log('  ❌ ' + f.n + (f.d ? ' → ' + f.d : ''));
  setTimeout(() => process.exit(results.some(r => !r.ok) ? 1 : 0), 200);
})().catch(e => { console.error('崩溃:', e.message); process.exit(1); });
