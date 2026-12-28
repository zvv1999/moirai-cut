// Only infrastructure-owned fields are adapted. Project names, media paths,
// prompts, captions and user-supplied evidence must round-trip unchanged.
export const release = "0.13.0";

export const recipes = {
 "product-photo": ["gpt-image-kits/phone-ugc-v1.svs","商品实拍图"],
 "detail-cut": ["seedance-kits/broll-v1.svs","产品细节补镜"],
 "video-call": ["seedance-kits/call-v1.svs","通话场景"],
 "camera-guide": ["seedance-kits/camera-reference-v1.svs","参考运镜"],
 "movement-guide": ["seedance-kits/motion-reference-v1.svs","参考动作"],
 "podcast": ["seedance-kits/podcast-v1.svs","播客场景"],
 "presenter": ["seedance-kits/speaker-v1.svs","单人口播"],
 "interview": ["seedance-kits/street-interview-v1.svs","街访场景"],
};

export function recipeKey(id) {
 if (Object.hasOwn(recipes,id)) return id;
 const match = Object.entries(recipes).find(([,v])=>v[0]===id);
 if (!match) throw Error("请选择 Moirai 制作指南中的补镜模板");
 return match[0];
}

export function verifyRuntime(info) {
 if (info?.product!=="Moirai" || info?.protocol!=="moirai.production@1" ||
     info?.version!==release || info?.project!=="moirai" || info?.ticksPerSecond!==120000)
     throw Error("Moirai 应用与工具版本不一致，请打开同一目录中的 Moirai 应用。");
 return info;
}

export function userError(error) {
 const message=String(error?.message??error);
 if (/hypit|\.svrun\b|\.svml\b/i.test(message))
  return "本机制作组件执行失败，请核对输入媒体和参数，并确认 Moirai 应用完整。";
 return message;
}

function moduleId(v) {
 return typeof v==="string" && v.startsWith("@hypit/") ? v.slice(7) : v;
}
function componentPin(m) {
 return {id:moduleId(m.name),version:m.version,sha256:m.manifest,fields:m.fields};
}
function nodeView(node) {
 const {generator,components,...v}=node;
 if (components) v.components=components.map(componentPin);
 if (generator) {
   const {request,module,kit,...g}=generator;
   // Internal transport requests are provider-specific and not editable job inputs.
   v.generator={...g,module:moduleId(module),...(kit?{kit:recipeKey(kit)}:{}),
        ...(request?.ports?{ports:request.ports}:{})};
 }
 return v;
}
export function jobView(v) {
 if (!v || typeof v!=="object") return v;
 if (Array.isArray(v)) return v.map(jobView);
 const out={...v};
 if (Array.isArray(v.jobs)) out.jobs=v.jobs.map(jobView);
 if (v.plan?.nodes) out.plan={...v.plan,nodes:v.plan.nodes.map(nodeView)};
 if (v.last?.steps) out.last={...v.last,steps:v.last.steps.map(step=>{
   if(!step.remote) return step;
   const {handle,checkpoint,...publicRemote}=step.remote;
   return {...step,remote:publicRemote};
 })};
 return out;
}
export function capabilitiesView(raw) {
 const {commit,version,components,services,unavailable,...data}=raw;
 return {...data,version:release,
   ...(components?{components:components.map(componentPin)}:{}),
   unavailable:unavailable.map(({reason,...v})=>({...v,reason:userError(reason)})),
   services:services.map(s=>({...s,offers:s.offers.map(o=>({...o,module:moduleId(o.module)}))}))};
}
