// Read sanitized JSON Lines collected in an isolated test run. Never connects to a service.
import {readFileSync} from 'node:fs';
import {reconcile} from './lib/ci.mjs';
try {
  if(process.argv.length!==3)throw Error('用法：node adapt-chain.mjs 独立环境采集.ndjson');
  const lines=readFileSync(process.argv[2],'utf8').replace(/^\uFEFF/,'').split(/\r?\n/).filter(l=>l.trim());
  const meta=JSON.parse(lines.shift()||'null');
  if(meta?.event!=='run'||meta.environment!=='isolated')throw Error('首条必须是隔离运行的 run 事件');
  const data={environment:meta.environment,run:meta.run,revision:meta.revision};
  const stages=new Set(['expected','binding','afterFirst','afterReplay','readonlyWriteStatus','history','export','archive']);
  for(const line of lines){
    const r=JSON.parse(line);
    if(r.run!==meta.run||!stages.delete(r.event))throw Error('批次混杂、阶段重复或未知事件');
    data[r.event]=r.value;
  }
  if(stages.size)throw Error('缺阶段 '+[...stages].join(', '));
  const report=reconcile(data);console.log(JSON.stringify(report,null,2));process.exitCode=report.ok?0:1;
}catch(error){console.error(error instanceof SyntaxError?'JSON 格式错误':error.message);process.exitCode=2;}
