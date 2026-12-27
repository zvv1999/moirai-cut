"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowUpRight, Search, AudioLines } from "lucide-react";
import { api } from "@/footage/library-api";
import { acceptLibrary } from "@/footage/library-session";
import guide from "@/footage/production-guide.json";
import "./guide.css";

type Timing = { seconds: number; durationTicks: number; reused: boolean };
type Runtime = {version: string; speechEstimate: boolean; product: string};
export default function Guide() {
 const [query, setQuery] = useState("");
 const [active, setActive] = useState("material");
 const [text, setText] = useState("");
 const [pace, setPace] = useState("normal");
 const [runtime, setRuntime] = useState<Runtime>();
 const [error, setError] = useState("");
 const [pending, setPending] = useState(false);
 const [timing, setTiming] = useState<Timing>();
 useEffect(() => {
   let mounted = true;
   void api<{libraryId:string}>("state").then(async ({libraryId}) => {
     if (!mounted || !acceptLibrary(libraryId)) return;
     const r = await api<Runtime>("moirai");
     if (mounted && r.product === "Moirai") setRuntime(r);
   }).catch(()=>{if(mounted) setError("请从 Moirai 应用启动本机服务。")});
   return ()=>{mounted = false};
 }, []);
 const matches = guide.filter(item=>[item.name,item.purpose,...item.steps].join(" ").toLowerCase().includes(query.trim().toLowerCase()));
 const current = matches.find(item => item.id === active) ?? matches[0];
 async function estimate() {
   if (pending || !text.trim() || !runtime?.speechEstimate) return;
   setPending(true);setError("");setTiming(undefined);
   try {setTiming(await api<Timing>("speech-estimate","POST",{text:text.trim(),pace}))}
   catch (e) {setError(e instanceof Error ? e.message : "估时失败，请检查口播内容。")}
   finally {setPending(false)}
 }
 return <main className="moirai-guide">
   <header><Link href="/footage"><ArrowLeft size={16}/>产品素材库</Link><span>Moirai {runtime?.version}</span></header>
   <h1>制作指南</h1>
   <div className="mg-columns">
   <section>
     <label className="mg-query"><Search size={16}/><input type="search" aria-label="查找制作功能" placeholder="查找制作功能" value={query} onChange={e=>setQuery(e.target.value)}/></label>
     <nav aria-label="制作功能">{matches.map(item=><button key={item.id} type="button" aria-pressed={item.id===current?.id} onClick={()=>setActive(item.id)}>{item.name}</button>)}</nav>
   </section>
   <section>
     {current ? <article>
       <h2>{current.name}</h2><p>{current.purpose}</p>
       <ol>{current.steps.map(step=><li key={step}>{step}</li>)}</ol>
       <Link className="mg-go" href={current.view==="projects"?"/projects":current.view==="library-projects"?"/footage?tab=projects":["shots","assets"].includes(current.view)?"/footage?tab="+current.view:"/footage?tab=understanding&view="+current.view}>{current.action}<ArrowUpRight size={16}/></Link>
     </article> : <p role="status">没有找到匹配功能，请换个关键词。</p>}
     <form onSubmit={e=>{e.preventDefault();void estimate()}}>
       <h2><AudioLines size={20}/>口播估时</h2>
       <textarea aria-label="口播文案" placeholder="输入一句口播，预估需要的画面时长" value={text} rows={3} disabled={pending} onChange={e=>{setText(e.target.value);setTiming(undefined)}}/>
       <div className="mg-actions"><select aria-label="口播语速" value={pace} disabled={pending} onChange={e=>{setPace(e.target.value);setTiming(undefined)}}>
         <option value="slow">舒缓</option><option value="normal">正常</option><option value="fast">快速</option>
       </select><button disabled={!runtime?.speechEstimate || pending || !text.trim()}>{pending ? "估算中" : "估算时长"}</button>
       <output aria-live="polite">{timing ? "约 "+timing.seconds.toFixed(2)+" 秒"+(timing.reused?" · 已复用":"") : null}</output></div>
       {error ? <p role="alert">{error}</p> : <p>{runtime && !runtime.speechEstimate ? "请切换到完整的 Moirai 本机制作环境。" : "估时只用于预排，最终按实际录音对齐。"}</p>}
     </form>
   </section>
   </div>
 </main>
}
