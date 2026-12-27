import { createHash } from "node:crypto";
import guide from "../../web/src/footage/production-guide.json" with {type:"json"};
import { recipes, release, verifyRuntime } from "./production-contract.mjs";
import { request, productTools } from "./footage-tools.mjs";
import { z } from "zod";
import { tool, respond } from "./footage-tools.mjs";

export function lookupResource(
	library,
	{ id, kind, query = "", offset = 0, limit = 24 },
) {
	const { version, resources } = library;
	const origin = { version };
	if (id) {
		const item = resources.find((x) => x.id === id);
		if (!item || (kind && item.kind !== kind))
			throw Error("找不到指定的内置资料");
		if (createHash("sha256").update(item.body).digest("hex") !== item.sha256)
			throw Error("资料校验失败");
		const chars = Array.from(item.body),
			end = Math.min(chars.length, offset + 6000);
		if (offset > chars.length) throw Error("偏移超出资料长度");
		return {
			...origin,
			...item,
			body: chars.slice(offset, end).join(""),
			offset,
			next: end === chars.length ? null : end,
		};
	}
	const term = query.trim().toLowerCase();
	const rank = (x) =>
		[x.id, x.title, x.body].findIndex((v) => v.toLowerCase().includes(term));
	const rows = resources
		.filter((x) => (!kind || x.kind === kind) && rank(x) >= 0)
		.sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
	return {
		...origin,
		total: rows.length,
		items: rows
			.slice(offset, offset + limit)
			.map(({ kind, id, title, sha256 }) => ({ kind, id, title, sha256 })),
	};
}

// The guide is built from the tools actually registered in this process. No
// third-party manuals, unverified executable examples or module paths are served.
export function productionGuide(tools) {
 const resources=[];
 function add(kind,id,title,body,properties) {
   const sha256=createHash("sha256").update(body).digest("hex");
   resources.push({kind,id,title,body,sha256,...properties});
 }
 for(const item of guide) {
   const actions=item.tools.split(" ").map(name=>"moirai_"+name);
   if(actions.some(name=>!tools.has(name))) throw Error("制作指南与本机工具版本不匹配");
   const route=item.view==="projects"?"/projects":"/footage?tab=understanding&view="+item.view;
   add("guide","guide/"+item.id,item.name,[item.purpose,...item.steps].join("\n"),{actions,route});
 }
 for(const {name,description,readOnly} of tools.values()){
   add("module",name,description.split("。")[0],description,{action:name,readOnly});
 }
 for(const [key,[,name]] of Object.entries(recipes)){
   add("kit",key,name,"用 moirai_job_capabilities 查询或填写模板参数。仅生成提示词，不提交任务。",{action:"moirai_job_capabilities",kit:key});
 }
 return {version:release,resources};
}

export function registerEngineLibrary(server) {
 tool(server,"moirai_runtime","核对当前 Moirai 制作服务版本、主时间线和可用的本机功能。",{}, async()=>{
    let runtime;
    try {runtime=await request(null,"moirai")}
    catch{throw Error("无法连接当前版本的 Moirai 服务，请打开同一目录中的应用并检查本机服务。")}
    return respond({...verifyRuntime(runtime),guide:"/guide",tools:productTools(server).size});
 },true);
 tool(server,"moirai_resources","按业务查 Moirai 制作指南、工具和补镜模板。guide 返回步骤、入口和可执行操作，module 查工具，kit 查模板。按 id 查看详情。",{
   id:z.string().min(1).max(200).optional(),
   kind:z.enum(["module","guide","kit"]).optional(),
   query:z.string().max(128).optional(), offset:z.number().int().nonnegative().optional(),
   limit:z.number().int().min(1).max(100).optional(),
 },async(args)=>respond(lookupResource(productionGuide(productTools(server)),args)),true);
}
