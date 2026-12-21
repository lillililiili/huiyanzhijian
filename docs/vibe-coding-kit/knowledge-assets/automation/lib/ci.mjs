import path from 'node:path';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const packages = ['apps/web', 'apps/admin-web', 'apps/platform'];
const pureTests = ['canonical','time01','sc01-sheath','bc01'].map(name=>'../../tests/backend/'+name+'.test.ts');
const recordKeys = ['id', 'spool', 'task', 'at', 'value', 'unit', 'result'];

function installedNpmCli() {
  const nodeDirectory=path.dirname(process.execPath);
  const search=[nodeDirectory,...(process.env.PATH || '').split(path.delimiter).filter(p=>path.isAbsolute(p))];
  const candidates=search.flatMap(p=>[
    path.join(p,'node_modules','npm','bin','npm-cli.js'),
    path.resolve(p,'../lib/node_modules/npm/bin/npm-cli.js'),
    path.resolve(p,'../share/nodejs/npm/bin/npm-cli.js')
  ]);
  const cli=candidates.find(p=>existsSync(p));
  if(!cli)throw Error('无法从 Node 安装目录或系统 PATH 定位 npm CLI，请使用已安装 npm 的 Node 环境');
  return cli;
}

function validateRelative(p) {
  return typeof p === 'string' && p.length > 0 && !p.startsWith('/') && !p.includes('\\') &&
    !p.includes(':') && !p.split('/').some(part => part === '..' || part === '.');
}

export function review(input, options = {}) {
  const workspace=path.resolve(options.workspace || root);
  const {changed, allowed, revision} = input;
  if (!/^[a-f0-9]{7,40}$/i.test(revision) || !Array.isArray(changed) || !changed.length ||
      !Array.isArray(allowed) || !allowed.length || ![...changed,...allowed].every(validateRelative)) throw Error('版本、差异或授权路径缺失/格式错误');
  const outside = changed.filter(p => !allowed.some(a => a.endsWith('/') ? p.startsWith(a) : a === p));
  const broad = changed.some(p => /^(contracts\/|package-lock\.json$|package\.json$)/.test(p));
  const targets = packages.filter(pkg => broad || changed.some(p =>
    p.startsWith(pkg + '/') || (pkg === 'apps/platform' && p.startsWith('tests/backend/'))));
  const manual = changed.filter(p => !broad && !packages.some(pkg => p.startsWith(pkg + '/')) &&
    !p.startsWith('tests/backend/') && !/^(docs\/|\.agents\/skills\/)/.test(p));
  const jobs = targets.flatMap(pkg => (pkg === 'apps/platform'
    ? (options.pureOnly?['pure-backend']:['pure-backend','build']) : ['test','build']).map(task => ({pkg,task})));
  if(options.pureOnly&&targets.some(pkg=>pkg!=='apps/platform')) throw Error('仅后端纯测试支持独立执行模式');
  const checks = [];
  if (options.execute && !outside.length && !manual.length) {
    if(jobs.length&&!options.workspace&&!existsSync(path.join(workspace,'.git')))
      throw Error('独立解压的工具包需要 --workspace 指定受信项目检出根目录');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key])=>
      /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG|LC_ALL)$/i.test(key)));
    env.TSX_DISABLE_CACHE='1';
    env.npm_config_offline='true';
    env.npm_config_logs_max='0';
    env.npm_config_update_notifier='false';
    for (const {pkg,task} of jobs) {
      const cwd=path.join(workspace,pkg);
      if (!existsSync(path.join(cwd,'package.json'))) throw Error('找不到子工程 '+pkg+'；请核对 --workspace 指定的根目录');
      const args = task === 'pure-backend'
        ? ['node_modules/tsx/dist/cli.mjs','--test',...pureTests] : [installedNpmCli(),'--prefix',cwd,'run',task];
      const r = spawnSync(process.execPath,args,{cwd,encoding:'utf8',timeout:600000,
        maxBuffer:16*1024*1024,env});
      if(r.error)throw Error('子工程执行异常 '+pkg+' / '+task+' ('+(r.error.code || 'spawn')+')');
      const lines=((r.stdout||'')+'\n'+(r.stderr||'')).split(/\r?\n/);
      checks.push({pkg,task,code:r.status,failedCases:lines.filter(l=>/^(not ok| ?[×✖]| FAIL )/.test(l)).slice(0,8).map(l=>l.slice(0,180))});
      if (r.status !== 0) break;
    }
  }
  return {ok:!outside.length && !manual.length && checks.every(r=>r.code===0),revision,
    mode:options.execute?'execute':'plan',outside,manual,jobs,checks};
}

function cleanRecords(rows, label, problems) {
  if (!Array.isArray(rows) || !rows.length) { problems.push(label+' 缺少记录'); return []; }
  const found = new Set();
  const result = [];
  for (const row of rows) {
    if (!row || !recordKeys.every(k=>typeof row[k]==='string' && row[k].length>0) ||
        !/^[+-]?\d+(\.\d+)?$/.test(row.value || '')) {problems.push(label+' 含不完整记录或非十进制字符串');continue;}
    if (found.has(row.id)) problems.push(label+' 记录号重复');
    found.add(row.id);
    result.push(Object.fromEntries(recordKeys.map(k=>[k,row[k]])));
  }
  return result.sort((a,b)=>a.id.localeCompare(b.id));
}

export function reconcile(input) {
  const problems=[];
  if(input.environment!=='isolated' || !input.run || !input.revision || input.readonlyWriteStatus!==403)
    problems.push('隔离身份或已登录只读写入拒绝证据不满足');
  const expected=cleanRecords(input.expected,'预期',problems);
  if(!input.binding || !expected.every(r=>r.spool===input.binding.spool && r.task===input.binding.task)) problems.push('任务绑定与预期归属不一致');
  if(!Number.isSafeInteger(input.afterFirst)||input.afterFirst!==expected.length||input.afterReplay!==input.afterFirst) problems.push('重放后计数或首轮计数异常');
  for(const key of ['history','export','archive']) {
    const actual=cleanRecords(input[key],key,problems);
    if(!isDeepStrictEqual(actual,expected))problems.push(key+' 与预期记录、归属、值、精度或单位不一致');
  }
  return {ok:problems.length===0,stage:'证据回读对账',run:input.run,records:expected.length,problems};
}

export function visual(input) {
  const problems=[];
  if(!Array.isArray(input.views)||!input.views.length||!Array.isArray(input.requiredWidths)||
    !input.requiredWidths.length||!Number.isFinite(input.maxControlWidth)||input.maxControlWidth<=0 ||
    !input.expectedRoute||!input.expectedValue||!input.expectedRow) throw Error('缺少视口或比较基线');
  const widths=new Set(input.views.map(v=>v.width));
  for(const width of input.requiredWidths) if(!widths.has(width)) problems.push('缺视口 '+width);
  for(const v of input.views) {
    const bad=[];
    if(!Number.isFinite(v.controlWidth)||v.controlWidth<=0||v.controlWidth>input.maxControlWidth)bad.push('控件宽度');
    if(!Number.isFinite(v.scrollWidth)||v.scrollWidth>v.width)bad.push('横向溢出');
    if(v.route!==input.expectedRoute)bad.push('返回路由');
    if(v.value!==input.expectedValue)bad.push('筛选值');
    if(v.result!==input.expectedRow)bad.push('查询结果');
    if(!Array.isArray(v.errors)||v.errors.length)bad.push('浏览器错误');
    if(!v.screenshot)bad.push('缺截图索引');
    if(bad.length)problems.push({width:v.width,bad});
  }
  return {ok:!problems.length,views:input.views.map(v=>({width:v.width,controlWidth:v.controlWidth,route:v.route,screenshot:v.screenshot})),problems};
}
