import { readFileSync } from 'node:fs';
import { review,reconcile,visual } from './lib/ci.mjs';
import { capacity,readiness,release } from './lib/ops.mjs';
import { evidence,knowledge,tutor } from './lib/bots.mjs';

const programs={B01:review,B02:reconcile,B03:visual,B04:capacity,B05:readiness,B06:release,B07:evidence,B08:knowledge,B09:tutor};
const [key,file,...flags]=process.argv.slice(2);
try {
  const options={execute:false,pureOnly:false};
  if(!Object.hasOwn(programs,key)||!file||(flags.length&&key!=='B01'))throw Error('用法：node run.mjs B01至B09 输入.json；只有 B01 接受执行参数');
  for(let i=0;i<flags.length;i++){
    if(flags[i]==='--execute')options.execute=true;
    else if(flags[i]==='--pure-only')options.pureOnly=true;
    else if(flags[i]==='--workspace'&&!options.workspace&&flags[i+1]&&!flags[i+1].startsWith('--'))options.workspace=flags[++i];
    else throw Error('无效参数。B01 可用 --execute [--workspace 项目根目录] [--pure-only]');
  }
  const raw=readFileSync(file,'utf8').replace(/^\uFEFF/,'');
  const data=JSON.parse(raw);
  const result=programs[key](data,options);
  console.log(JSON.stringify({id:key,...result},null,2));
  process.exitCode=result.ok?0:1;
} catch(error){console.error('输入或运行错误：'+(error instanceof SyntaxError?'JSON 格式错误':error.message));process.exitCode=2;}
