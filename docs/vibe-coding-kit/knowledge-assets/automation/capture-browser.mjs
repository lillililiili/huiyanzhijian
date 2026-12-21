// A fresh Chromium context reads a local fixture or a specifically named, isolated localhost instance.
import {mkdir,readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {createRequire} from 'node:module';
import {visual} from './lib/ci.mjs';

let browser;
try{
  const [jobFile,out]=process.argv.slice(2); if(!jobFile||!out)throw Error('用法：node capture-browser.mjs 任务.json 截图目录');
  const config=JSON.parse((await readFile(jobFile,'utf8')).replace(/^\uFEFF/,''));
  const fixture=fileURLToPath(new URL('./fixtures/filter.html',import.meta.url));
  const url=config.url==='fixture'?new URL('./fixtures/filter.html',import.meta.url):new URL(config.url);
  if(config.url!=='fixture'&&(!['127.0.0.1','localhost'].includes(url.hostname)||url.protocol!=='http:'||
    url.username||url.password||!url.port||Number(url.port)<10000||config.isolated!==true))throw Error('仅可运行本地样页或明确标为隔离的本机高端口 HTTP 实例');
  const require=createRequire(import.meta.url);
  const pw=process.env.PLAYWRIGHT_MODULE?require(path.resolve(process.env.PLAYWRIGHT_MODULE)):require('playwright');
  browser=await pw.chromium.launch({headless:true,...(process.env.CHROMIUM_EXE?{executablePath:process.env.CHROMIUM_EXE}:{})});
  await mkdir(out,{recursive:true});
  const views=[];
  for(const width of config.requiredWidths){
    const context=await browser.newContext({viewport:{width,height:820},serviceWorkers:'block',acceptDownloads:false});
    if(config.url==='fixture')await context.route('**/*',route=>route.request().url().split('#')[0]===url.href?route.continue():route.abort());
    else await context.route('**/*',route=>new URL(route.request().url()).origin===url.origin?route.continue():route.abort());
    const page=await context.newPage();const errors=[];
    page.on('pageerror',e=>errors.push(e.name));
    page.on('console',m=>{if(m.type()==='error')errors.push('console.error');});
    await page.goto(config.url==='fixture'?('file:///'+fixture.replace(/\\/g,'/').replace(/^\//,'')):url.href);
    const s=config.selectors;
    await page.locator(s.toggle).click();await page.locator(s.filter).selectOption(config.expectedValue);
    await page.locator(s.apply).click();await page.locator(s.next).click();await page.locator(s.back).click();
    const h=await page.locator(s.control).boundingBox();
    const screenshot='viewport-'+width+'.png';await page.screenshot({path:path.join(out,screenshot),fullPage:true});
    views.push({width,scrollWidth:await page.evaluate(()=>document.documentElement.scrollWidth),
      controlWidth:h?.width,route:await page.evaluate(()=>location.hash),value:await page.locator(s.filter).inputValue(),
      result:(await page.locator(s.row).innerText()).trim(),errors,screenshot});
    await context.close();
  }
  const report=visual({...config,views});console.log(JSON.stringify(report,null,2));process.exitCode=report.ok?0:1;
}catch(error){console.error(error.message);process.exitCode=2;}finally{await browser?.close();}
