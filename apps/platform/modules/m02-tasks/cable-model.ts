// U0/U 型号取 kV 前的额定电压 U，例如 0.6/1kV 取 1，6/10kV 取 10。
export function parseModelDims(modelText:string|null|undefined):{voltageKv:number|null;areaMm2:number|null;cores:number|null}{
 if(!modelText||typeof modelText!=='string')return {voltageKv:null,areaMm2:null,cores:null};
 const vm=/(?:\/|^|[^\d.])(\d+(?:\.\d+)?)\s*kV/i.exec(modelText);
 const voltage=vm?Number(vm[1]):null;
 const voltageKv=voltage!==null&&voltage>0&&voltage<=1000?voltage:null;
 const cm=/(?:[-_\s])([13])\s*[*×xX]\s*(\d{2,4})(?:\D|$)/.exec(modelText);
 if(cm)return {voltageKv,cores:Number(cm[1]),areaMm2:Number(cm[2])};
 const am=/(\d{2,4})\s*(?:mm2|mm²|平方)/i.exec(modelText);
 return {voltageKv,cores:1,areaMm2:am?Number(am[1]):null};
}
