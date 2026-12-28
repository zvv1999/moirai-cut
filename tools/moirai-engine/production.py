"""One local, resumable path from original files to editor-native production tasks."""
import os,sys,json,time,re
from pathlib import Path
from scan_audio import dump,digest
from script_cut import tool
from cut_io import key_of
from production_intake import collect
from production_verify import check,collect_files
from production_layers import from_project,from_voice
from production_match import arrange
from production_review import read,parse,publish
from production_catalog import persist
from reference_io import read_project
from production_resilience import retry, finish_revision
from production_version import APP, COLD

def pin(asset):
    return dict(id=asset['id'],revision=asset['revision'])

class Order:
    def __init__(self,c):
        self.c=c
        self.w=Path(c['directory']).expanduser().resolve()
        root=Path(c['folder']).expanduser().resolve(strict=True)
        if self.w==root or root in self.w.parents:raise ValueError('任务目录不得位于原片目录内')
        self.w.mkdir(exist_ok=True,parents=True)
        self.lib=c['libraryId']
    def call(self,operation,**kw):
        def invoke():
            return tool(operation,libraryId=self.lib,**kw)
        if (operation=='catalog' or
                (operation=='plan' and kw.get('requestId')) or
                (operation=='knowledge' and not kw.get('save'))):
            return retry(operation,invoke,self.w)
        return invoke()
    def once(self,operation,**kw):
        cache=self.w/'receipts'/(key_of([self.lib,operation,kw])+'.json')
        if cache.is_file():return read(cache)
        result=self.call(operation,**kw)
        dump(cache,result)
        return result
    def record_visuals(self):
        c,w=self.c,self.w
        ledger=w/'visual-ledger.json'
        declaration=dict(libraryId=self.lib,products=c['products'],pages=read(w/'pages.json'))
        if c.get('reviewCuts') and ledger.exists():
            stored=read(ledger)
            for item in stored['pages']:
                p=w/'answers'/f"{item['page']:02}.json"
                if digest(p)!=item.get('answerSha256'):
                    raise ValueError('首次看图记录已固定，不能在选镜后修改分值或判定。停止该批并保留证据')
        items=parse(c,w)
        if c.get('qualityRequired'):
            declaration['qualitySha256']=digest(w/'quality.json')
        if ledger.is_file():
            previous=read(ledger)
            old=previous['pages']
            for page in old:page.pop('answerSha256',None)
            if previous!=declaration:raise ValueError('图页或商品外观改变，需重新复核')
        for page in declaration['pages']:
            page['answerSha256']=digest(w/'answers'/f"{page['page']:02}.json")
        if c.get('reviewCuts') and ledger.exists():
            if declaration!=read(ledger):raise ValueError('画面证据已经改变')
        else:dump(ledger,declaration)
        return items
    def learn(self,rows=None):
        c,w=self.c,self.w
        facts=[]
        policies=[]
        paths=[]
        for i,ref in enumerate(c.get('references',[])):
            doc=read_project(Path(ref['path']),ref.get('track'))
            payload=dict(draft=doc)
            if 'mainTrack' in doc['origin']:payload['track']=doc['origin']['mainTrack']
            observation=self.once('knowledge',action='inspect',save=True,name=c['name']+f' 参考{i+1}',payload=payload)
            if observation['referenceId'] in {a['referenceId'] for a in facts}:raise ValueError('同一份工程不能重复计作独立参考')
            dump(w/f'inspect{i}.json',observation)
            path=self.once('knowledge',action='distill',name=c['name']+' '+ref['style'],save=True,
                payload=dict(samples=[dict(referenceId=observation['referenceId'],phases=ref['phases'])]))
            dump(w/f'policy{i}.json',path)
            policies.append(path);facts.append(observation);paths.append(doc)
        report=[]
        for i,source in enumerate(policies):
            for j,test in enumerate(facts):
                if i==j:continue
                phases=source['policy']['phases']
                if len(phases)!=len(self.c['references'][j]['phases']):continue
                through=[s['through'] for s in c['references'][j]['phases']]
                spans=[sum(t['durationMs']for t in test['shots'][a:b])/test['activeMs'] for a,b in zip([0]+through,through)]
                deltas=[round(100*(a['share']-b),2)for a,b in zip(phases,spans)]
                report.append(dict(trained=source['pin'],heldOut=test['referenceId'],phaseShareErrorPP=deltas,
                    maxAbsPP=max(map(abs,deltas)),observedCuts=len(test['shots']),predictedCuts=sum(
                    max(t['minBeats'],round(test['activeMs']*.001*t['share']/t['secondsPerCut']))for t in phases)))
        dump(w/'holdout.json',report)
        if paths:
            i=c['templateIndex']
            doc,rule=paths[i],policies[i]
        else:
            if c.get('modes')!=['script']:raise ValueError('参考或裂变需要工程')
            doc,rule=None,dict(pin=c['policyPin'])
        if 'script' not in c.get('modes',['script']):return doc,None,rule
        script=self.call('knowledge',action='apply',pin=rule['pin'],payload=dict(target=c['target']))
        from production_allocate import supports_distinct
        if c.get('cold') and script['distinctSources'] and not supports_distinct(rows,script['shots']):
            rule=self.once('knowledge',action='tune',pin=rule['pin'],name=c['name']+' '+ref['style'],save=True,
                payload=dict(patch=dict(distinctSources=False),instruction='通过审核且时长合适的独立原片不足，允许同片不同区间，保持分镜互斥'))
            dump(w/'allocation-policy.json',rule)
            script=self.call('knowledge',action='apply',pin=rule['pin'],payload=dict(target=c['target']))
        compact=lambda t:re.sub(r'[\W_]+','',t)
        if compact(''.join(c['captions']))!=compact(''.join(r['text']for r in c['target']['script'])):raise ValueError('脚本文字与字幕不符')
        if script['sku']!=c['products'][c['sku']]['alias']:raise ValueError('规则目标与商品不一致')
        dump(w/'script-plan.json',script)
        return doc,script,rule
    def creative(self,kind,label,**content):
        return pin(self.once('save_creative',kind=kind,baseRevision=0,name=self.c['name']+' '+label,content=content))
    def assets(self,doc,plan,rule,sl,picks):
        c,w=self.c,self.w
        tracks=[]
        speaker=None
        if c.get('narration')=='local-stock':
            from production_narrator import stock_track
            tracks=[(mode,stock_track(w,mode,sl[mode])) for mode in ('reference','script') if mode in sl]
            if 'variation' in sl and c.get('reviewCuts'):
                tracks.append(('variation',stock_track(w,'variation',sl['variation'],c['locks'],tracks[0][1])))
        elif 'reference' in sl:
            end=sl['reference'][-1]
            tracks.append(('reference',from_project(c,w,doc,end['startTicks']+end['durationTicks'])))
        if 'script' in sl and c.get('narration')!='local-stock':
            if c.get('voiceExpiry',0)<=time.time():raise ValueError('旁白授权已过期')
            config=read(Path(c['voice']['config']))
            if config.get('authorized') is not True or not c.get('voiceAuthorization'):raise ValueError('缺明确音色授权')
            if config['lines']!=[a['text']for a in c['target']['script']]:raise ValueError('台词与授权范围不匹配')
            out=Path(c['voice']['folder'])
            if any(not (out/f'line{i+1}.json').is_file() for i in range(len(config['lines']))):
                from production_voice import render
                render(config,out)
            clone=from_voice(c,w,plan)
            grant=dict(assetRef=clone[0]['voiceAssetRef'],authorizationRef=c['voiceAuthorization'],scope=c['scope'],expiresAt=c['voiceExpiry'])
            speaker=self.creative('voice','本地授权声线',grant=grant)
            tracks.append(('script',clone))
        from production_allocate import caption_style
        styles={}
        for mode,items in tracks:
            style=c['style']
            if c.get('screenRevision'):
                import production_phrases as phrases
                parts=phrases.captions(w,sl[mode],items)
                items.extend(parts)
                dump(w/'layers'/mode/'phrases.json',parts)
                style=phrases.style(style,picks[mode][0]['outputSize'],parts)
            elif c.get('reviewCuts'):
                style=caption_style(style,picks[mode][0]['outputSize'],sl[mode])
            styles[mode]=style
        dump(w/'styles.json',styles)
        variants={}
        for m,items in tracks:
            display={'script':'脚本','reference':'参考','variation':'裂变'}[m]
            style=self.creative('style','字幕版式',style=styles[m])
            layers=pin(self.once('save_tracks',name=c['name']+' '+display+'声画层',items=items,baseRevision=0))
            slots=[{**{k:v for k,v in s.items()if k!='cue'},'purpose':'情境示意' if s['cue'].get('illustration') else '辅助场景' if s['cue'].get('neutral')else '商品实拍'} for s in sl[m]]
            origin=(dict(derivation=dict(pin=rule['pin'],target=c['target'])) if m=='script'
                    else dict(referenceId=read(w/f'inspect{c["templateIndex"]}.json')['referenceId']))
            anchor=self.creative('template',display+'节奏',slots=slots,**origin)
            variants[m]=dict(rule=anchor,assets=[style,layers]+([speaker] if m=='script' and speaker else []))
        if 'variation' in sl and 'variation' not in variants:variants['variation']=variants['reference']
        dump(w/'creative.json',variants)
        return variants
    def execute(self,m,sl,picks,pins,items,assets,base):
        c=self.c
        folder=self.w/'results'/m
        folder.mkdir(exist_ok=True,parents=True)
        title={'reference':'参考复刻','variation':'定镜裂变','script':'品牌新脚本'}[m]
        selected={s['key']:items[r['loc']]['publishedRelease']['id'] for s,r in zip(sl,picks,strict=True)}
        payload=dict(name=c['name']+' '+title,mode=m,productId=pins[c['sku']]['id'],scope=c['scope'],
            choices=selected,contextKeys=[s['key']for s in sl if s['cue'].get('neutral')],**assets)
        # The assignment has checked all time ranges. A camera may contain several takes.
        if c.get('cold') and len({a['row']['originalSha256'] for a in picks}) < len(picks):
            payload['allowRepeat']=True
        if c.get('screenRevision'):
            offsets={}
            lengths={}
            for s,r in zip(sl,picks,strict=True):
                published=items[r['loc']]
                offset=max(0,r['selectedStart']-published['startTicks'])
                length=r['selectedEnd']-r['selectedStart']
                if length!=s['durationTicks']:lengths[s['key']]=length
                room=published['endTicks']-published['startTicks']-length
                if room<0 or abs(published['startTicks']+min(offset,room)-r['selectedStart'])>4000:
                    raise ValueError('已发布分镜不能覆盖复核区域')
                offsets[s['key']]=min(room,offset)
            payload.update(sourceOffsets=offsets,sourceDurations=lengths,phraseCaptions=True)
        if m=='variation':payload.update(baseTask=base['id'],lockNumbers=c['locks'])
        task=self.call('plan',requestId='batch-'+key_of(payload),**payload)
        dump(folder/'request.json',payload)
        dump(folder/'plan.json',task)
        if task['gaps'] or len(task['cuts'])!=len(sl):raise ValueError(f"素材缺口 {task['gaps'][:3]}")
        for i,(cut,s)in enumerate(zip(task['cuts'],sl),1):
            if cut['releaseId']!=selected[s['key']] or any(cut[k]!=s[k]for k in ('key','startTicks','durationTicks')):raise ValueError('用镜或时间漂移')
            if c.get('cutReview'):
                from production_board import verify_cut
                verify_cut(picks[i-1],items[picks[i-1]['loc']],cut)
            if m=='variation':
                prev=base['cuts'][i-1]
                same=cut['releaseId']==prev['releaseId']
                if same!=(i in c['locks']) or same and (not cut['locked']or cut['trimStart']!=prev['trimStart']):
                    raise ValueError('锁镜或换镜不符合指令')
        def current():
            return self.call('productions',taskId=task['id'])['run']
        print(title,task['id'],task['status'],flush=True)
        def assemble(live):
            return self.call('assemble',taskId=live['id'],baseRevision=live['revision'])
        def deliver(live,pid,rev):
            return self.call('deliver',taskId=live['id'],projectId=pid,
                             baseRevision=live['revision'],projectRevision=rev)
        project,task=finish_revision(task,current,assemble,deliver,self.w)
        if not (folder/'project.json').exists():
            dump(folder/'project.json',project)
        dump(folder/'delivered.json',task)
        if task['status']!='delivered' or not task.get('delivery'):raise ValueError('缺交付回读')
        return task
    def supplements(self):
        extra=[]
        grouped={}
        for name,spec in self.c.get('illustrations',{}).items():
            if not re.fullmatch('[A-Za-z0-9_-]{1,48}',name) or spec.get('illustrationOnly') is not True or spec.get('claim'):
                raise ValueError('合成镜头只能作为说明性辅助镜头')
            cfg=dict(self.c,directory=spec['directory'],folder=spec['folder'],exclude=[],reviewTerms=[],illustrations={})
            order=Order(cfg)
            readings=order.record_visuals()
            if len(readings)!=1 or readings[0]['code']!='-' or readings[0]['row']['originalSha256']!=spec['sha256']:
                raise ValueError('补镜需要单独画面回执、来源摘要和中性判定')
            persist(cfg,order.w,readings,read(self.w/'products.json'))
            record=readings[0]
            record.update(loc='aux-'+name,illustration=name)
            record['action']='情境示意 · '+record['action']
            extra.append(record)
            grouped[record['loc']]=(cfg,order.w,[record])
        return extra,grouped

    def run(self,planning=False):
        c,w=self.c,self.w
        if retry('runtime',lambda:tool('runtime'),w)['version']!=APP:raise ValueError('应用与制作工具不匹配')
        if not c.get('cold'):
            from production_preflight import check_fixed
            saved=read(w/'library-plan.json')
            if any(saved[k]!=c[k] for k in ('libraryId','folder','products','sku')):
                raise ValueError('素材库、目录或商品已变化，请重新扫描')
            check_fixed(w,saved)
            c.update(qualityRequired=True,libraryWorkflow=1)
        rows=self.record_visuals()
        persist(c,w,rows)
        doc,plan,rule=self.learn(rows)
        extra,groups=self.supplements()
        if c.get('cold'):
            from production_allocate import allocate
            slots,picks=allocate(c,w,rows,doc,plan)
            if c.get('reviewCuts'):
                from production_board import storyboard,conform
                board=storyboard(w,slots,picks,c['locks'],Path(c['folder']) if c.get('cutReview') else None)
                if planning:return board
                if not (w/'reviewed.json').is_file():
                    raise ValueError('请按 storyboard.json 逐镜复核画面和旁白后写 reviewed.json')
                reviews=read(w/'reviewed.json')
                conform(board,slots,reviews)
                if c.get('screenRevision'):
                    from production_phrases import check_copy,plain,visual_claims
                    claims=visual_claims(reviews)
                    evidence={m:check_copy(m,lines,[reviews['cutChecks'][r['cut']-1]for r in board['modes'][m]],claims)
                              for m,lines in slots.items()}
                    if plain(slots['reference'][0]['caption'])==plain(slots['script'][0]['caption']):
                        raise ValueError('独立新脚本需要不同的开场观点')
                    dump(w/'copy-review.json',dict(brief=c['commercialBrief'],visualClaims=claims,modes=evidence))
                dump(w/'final-slots.json',slots)
        else:
            slots,picks=arrange(c,w,rows+extra,doc,plan)
        assets=self.assets(doc,plan,rule,slots,picks)
        used={a['loc'] for group in picks.values() for a in group}
        pins,actual=publish(c,w,rows,used-set(groups))
        for loc in sorted(used.intersection(groups)):
            _,more=publish(*groups[loc],{loc})
            actual.update(more)
        done={};errors={}
        for mode in slots:
            if mode=='variation' and 'reference' not in done:
                errors[mode]='缺正式基础任务'
                continue
            try:
                done[mode]=self.execute(mode,slots[mode],picks[mode],pins,actual,assets[mode],done.get('reference'))
                verified=retry('verify-'+mode,lambda:check(done[mode],w),w)
                opener=Path(__file__).resolve().parents[3]/'Moirai 导入剪映.app'
                retry('collect-'+mode,lambda:collect_files(verified,w/'交付',opener),w)
            except Exception as e:
                errors[mode]=str(e)
                print(mode,e,file=sys.stderr,flush=True)
        if errors:
            dump(w/'failed.json',errors)
            raise ValueError(errors)
        (w/'failed.json').unlink(missing_ok=True)
        dump(w/'completed.json',{k:v['id']for k,v in done.items()})
        return read(w/'completed.json')

def main():
    os.umask(0o077)
    if len(sys.argv)==3 and sys.argv[1] in ('library','understand'):
        from production_intake import library_only
        print(json.dumps(library_only(*sys.argv[1:]),ensure_ascii=False))
        return
    if sys.argv[1:2] in (['start'],['finish'],['storyboard']):
        from production_cold import main as cold
        return cold(sys.argv[1:],Order)
    if sys.argv[1:]==['schema']:
        print(json.dumps(dict(version=APP,coldVersion=6,coldRevision=COLD,libraryWorkflow=1,commands=['library','understand','scan','run','start','storyboard','finish'],required=['directory','libraryId','folder','products','sku','name','authorizeLocalLibrary','scope','style'],modes=['reference','variation','script'],fixed=['references','templateIndex','cues','audioMap'],variation=['locks'],script=['policyPin or references + templateIndex','target','captions','voice','voiceExpiry','voiceAuthorization','scriptCues'],optional=['reviewTerms','exclude','illustrations'],
            reference=['path','style','phases'],product=['alias','appearance'],cue=['any','prefer','avoid','neutral'],voice=['config','folder'],unit='120000 ticks/sec'),ensure_ascii=False))
        return
    if len(sys.argv)!=3 or sys.argv[1] not in ('scan','run'):raise ValueError('production scan|run 工单.json 或 production schema')
    order=Order(read(Path(sys.argv[2])))
    result=collect(order.c,order.w) if sys.argv[1]=='scan' else order.run()
    print(json.dumps(result,ensure_ascii=False))

if __name__=='__main__':main()
