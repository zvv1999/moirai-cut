"""Publish an editable short-caption lane, apart from the full spoken line."""
import re
from collections import Counter
from cut_io import HZ
from scan_audio import meters, dump
from production_review import read

LIMIT=12
PUNCT=re.compile(r'[\s，、,。！？!?；;：:…“”‘’]')
DESCRIBE=re.compile(r'画面[中里上下]|镜头[中里下]|第一帧|第[二三]帧|(?:画面|背景|桌面|桌上|墙面|右边|左边|旁边|前景|中间)(?:是|有|摆着|放着|可见|排列|出现)|'
                    r'可见一|同框|映入眼帘|一只手[将向把拿握]|戴着?.{0,5}的[男女]子|手持.{0,8}(?:杯|瓶|壶)')
EMPTY_COPY=re.compile(r'全网最低|全网第一|百分之百|零风险|每(?:一)?(?:杯|份|件|款|次|盒|种)都|全部现做|保证见效|包治|销量第一|限时秒杀|最后\d+件|闭眼入|必买神器|绝绝子|品质之选')
COLOR=re.compile(r'[红橙黄绿青蓝紫黑白灰金银粉棕褐米]色')


def visual_claims(review):
    """The reviewing agent supplies visible facts for this cut, never a product preset."""
    terms=review.get('visualClaims',[])
    if not isinstance(terms,list) or any(
            not isinstance(t,str) or not 2<=len(plain(t))<=40 for t in terms):
        raise ValueError('visualClaims 需为本批旁白中各项可见事实的短语数组，每项 2 至 40 字')
    return tuple(dict.fromkeys(plain(t) for t in terms))



def plain(text):return PUNCT.sub('',text)


# These describe an observer reporting on the footage, or instructions for
# replaying a demonstration. They are not customer copy in two-input mode.
PLAY_BY_PLAY=re.compile(
    r'(?:先看|再看|看看|来看|瞧瞧|看着|看一看).{0,14}(?:怎么|如何|过程|倒入|端起|放入)|'
    r'(?:看|瞧)[一这][杯瓶份盘盒壶碗件款张个支条套台双块只把][\u4e00-\u9fff]{1,8}$|'
    r'(?:两个人|两人|几个人|一群人|两位|一名|有人).{0,4}(?:并肩坐|坐在|坐着|站着|走来|举起|正在|在喝|拿着|看向)|'
    r'^(?:也)?有.{0,6}(?:结伴|路过|经过).{0,4}的人$|'
    r'(?:有[人位]|男子|女子|女生|男生|女孩|男孩|顾客|师傅|店员|他正|她正).{0,5}(?:低头|抬手|拿起|倒入|举杯|放入|入镜|转身|结伴而来)|'
    r'(?:杯里|壶里|盘中|碗里|桌上|手上|瓶中|盒内|眼前).{0,5}(?:倒好|盛满|装着|放着|出现|倒出)|'
    r'(?:手一抬|手一伸|拿起|摇匀|滤入|倒进|倒入|倒出|取出|装进|放进|端起).{0,9}(?:入杯|杯中|杯里|酒液|瓶子|杯子|盘中|手中|桌面|盒子|容器|滤入)|'
    r'^(?:再|然后|接着|先)?(?:倒好|滤入|摇匀|举杯|拿起|抬手|放下|装盘|倒入|倒出|放入|拿在手里).{0,7}$')


def check_story(mode, lines):
    for i,line in enumerate(lines,1):
        if DESCRIBE.search(line) or PLAY_BY_PLAY.search(plain(line)) or EMPTY_COPY.search(line):
            raise ValueError(f'{mode} 第 {i} 句仍在播报动作、邀请观看过程或泛化承诺。改写成想解决的烦恼、值得来的理由或一句真实邀约。画面动作只放关键词。')
    if len(lines)>1:
        first,second=map(plain,lines[:2])
        if len(second)>=4 and second in first:
            raise ValueError(f'{mode} 第 2 句照抄开场，请给出新的顾客利益')


def check_brief(idea):
    keys=('audience','occasion','reason','ending')
    doc=idea.get('brief')
    if not isinstance(doc,dict) or not all(isinstance(doc.get(k),str) and 2<=len(doc[k].strip())<=90 for k in keys):
        raise ValueError('idea.json 的 brief 需写明 audience、occasion、reason、ending')
    if PLAY_BY_PLAY.search(plain(doc['reason'])) or re.search('(?:过程|调法|步骤).{0,3}看得见|在眼前.{0,4}(倒|拿|放|调)',doc['reason']):
        raise ValueError('brief.reason 需说清这件事给顾客带来的价值，不能只说制作过程可见')
    if any(EMPTY_COPY.search(doc[k]) for k in keys):
        raise ValueError('创意简报有无法从实拍证实的促销或功效承诺')
    return {k:doc[k].strip() for k in keys}


def check_copy(mode,rows,observations,claims=()):
    check_story(mode,[r['caption'] for r in rows])
    text=''.join(r['caption'] for r in rows)
    if DESCRIBE.search(text) or EMPTY_COPY.search(text):
        raise ValueError(f'{mode} 旁白包含逐物描述或空泛营销，请改成顾客的处境、选择或邀请')
    seen=Counter(plain(r['caption']) for r in rows if len(plain(r['caption']))>=5)
    if any(n>1 for n in seen.values()):
        raise ValueError(f'{mode} 旁白重复，须推进下一层意思')
    themes=[set(p[i:i+2] for i in range(len(p)-1)) for p in (plain(r['caption'])for r in rows)]
    if any(len(a&b)>=max(3,.7*min(len(a),len(b))) for a,b in zip(themes,themes[1:])):
        raise ValueError(f'{mode} 相邻两镜文案过于接近，请推进一句新意')
    direct=0
    for i,(row,checks) in enumerate(zip(rows,observations,strict=True),1):
        line=plain(row['caption'])
        frames=[plain(frame) for frame in checks]
        if not line:raise ValueError(f'{mode} 第 {i} 句缺少有效文字')
        if len(line)>=4 and any(line in frame for frame in frames):direct+=1
        facts=(*COLOR.findall(line),*(t for t in claims if t in line))
        unknown=[t for t in facts if not any(t in frame for frame in frames)]
        if unknown:raise ValueError(f'{mode} 第 {i} 句的 {unknown[0]} 在实剪图中未核实，请改写')
    if direct*2>=len(rows):
        raise ValueError(f'{mode} 旁白照抄实剪描述，请将可见依据与对顾客说的话分开')
    return dict(lines=len(rows),copiedObservations=direct)


def split_line(text):
    # Punctuation provided by the writer wins. If an unpunctuated line is
    # too long, choose a balanced break without splitting a number or a word.
    chars=[]
    breaks=set()
    for ch in text:
        if PUNCT.fullmatch(ch):
            breaks.add(len(chars))
            if ch.isspace() and chars and chars[-1].isascii():chars.append(' ')
        else:chars.append(ch)
    src=''.join(chars).strip()
    if not src:raise ValueError('没有可展示的字幕')
    n=len(src)
    best={0:(0,[])}
    for end in range(1,n+1):
        for start in range(max(0,end-LIMIT),end):
            if start not in best:continue
            block=src[start:end].strip()
            if not block:continue
            if end<n and re.match('[0-9A-Za-z]',src[end-1]) and re.match('[0-9A-Za-z]',src[end]):
                continue
            length=len(block)
            penalty=12+(length-8)**2
            if length<3:penalty+=65
            if end<n:
                if end in breaks:penalty-=39
                if src[end-1] in '吗了呢吧呀啊着过好点来去':penalty-=7
                if src[end-1] in '把向给从和与也再跟的让最每那这很而或':penalty+=21
                if src[end] in '们的了吗呢吧呀':penalty+=26
            if start in breaks and end==n:penalty-=8
            score=penalty+best[start][0]
            if end not in best or score<best[end][0]:best[end]=(score,best[start][1]+[block])
    if n not in best:raise ValueError('字幕包含超过 12 个字符的连续单词，请缩短')
    return best[n][1]


def partition(slot,voice):
    groups=split_line(slot['caption'])
    levels=meters(voice['path'],step=20)
    energies=levels['windows']
    d=slot['durationTicks']
    step=levels['stepMs']*HZ//1000
    active=[i for i,v in enumerate(energies) if v>-42]
    if not active:raise ValueError('无法对齐无声旁白')
    a,b=active[0]*step,min(d,(active[-1]+1)*step)
    bounds=[0]
    weights=[len(plain(g)) for g in groups]
    minimum=min(round(HZ*.86),d//len(groups))
    for i in range(1,len(groups)):
        target=a+(b-a)*sum(weights[:i])/sum(weights)
        lo=bounds[-1]+minimum
        hi=d-(len(groups)-i)*minimum
        choices=[j for j in range(max(0,round(target/step)-18),min(len(energies),round(target/step)+19))
                 if lo<=j*step<=hi]
        # Seek an acoustic gap close to the phrase boundary. Keep all words
        # visible even when the synthesizer runs syllables together.
        def cost(j):
            return abs(j*step-target)/HZ*52+max(-54,max(energies[max(0,j-1):j+2]))
        ticks=min(choices,key=cost)*step if choices else max(lo,min(hi,round(target)))
        bounds.append(ticks)
    bounds.append(d)
    return [dict(kind='caption',text=g,startTicks=slot['startTicks']+l,durationTicks=r-l)
            for g,l,r in zip(groups,bounds[:-1],bounds[1:],strict=True)]


def captions(w,slots,voices):
    items=[]
    for slot,voice in zip(slots,voices,strict=True):
        parts=partition(slot,voice)
        if ''.join(plain(p['text'])for p in parts)!=plain(slot['caption']):raise ValueError('字幕丢字')
        items.extend(parts)
    if len(items)+len(voices)>1000:raise ValueError('字幕和配音片段超过时间线容量')
    return items


def style(base,canvas,items):
    width,height=canvas
    px=int(min(.039*height, .80*width/max(1,max(len(t['text']) for t in items)),.059*width))
    if px<12:raise ValueError('画布过小，无法安全排字幕')
    return dict(base,size=px,y=round(.212*height),color='#FFFDF6')


def verify(doc,project,planned):
    import json,math
    layers=[s for t in doc['tracks'] if t['type']=='text' for s in t['segments']]
    layers.sort(key=lambda z:z['target_timerange']['start'])
    if len(layers)!=len(planned):raise ValueError('未导出全部短字幕')
    rendered={x['id']:json.loads(x['content'])for x in doc['materials']['texts']}
    fps=doc['fps']
    def us(t):return math.floor(math.floor(t*fps/HZ+.5)*1e6/fps+.5)
    for s,r in zip(layers,planned,strict=True):
        text=rendered[s['material_id']]
        t=s['target_timerange']
        if text['text']!=r['text'] or not 0<len(text['text'])<=LIMIT:
            raise ValueError('剪映字幕与已核对的字幕不一致')
        if t['start']!=us(r['startTicks']) or t['start']+t['duration']!=us(r['startTicks']+r['durationTicks']):
            raise ValueError('剪映字幕时间偏移')
        if not text['styles'][0].get('strokes'):raise ValueError('剪映字幕未携带对比描边')
    timeline=[e for t in project['scenes'][0]['tracks']['overlay'] for e in t['elements'] if e['type']=='text']
    if len(timeline)!=len(planned) or any(not e['params'].get('background.enabled')for e in timeline):
        raise ValueError('主工程字幕轨或背景缺失')
    return dict(segments=len(planned),longest=max(len(t['text'])for t in planned),source='speech-energy')
