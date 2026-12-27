"""Optional local-only narration with an explicitly licensed speaker and local weights."""
import os, json, sys, wave, hashlib
from pathlib import Path

def render(cfg,folder):
    if cfg.get('authorized') is not True or not cfg.get('scope','').strip():
        raise ValueError('缺少本机旁白克隆授权')
    model=Path(cfg['model']).resolve(strict=True)
    sample=Path(cfg['sample']).resolve(strict=True)
    if not model.is_dir() or not sample.is_file() or not cfg.get('transcript'):
        raise ValueError('需要本地模型、授权录音及原文')
    if hashlib.sha256(sample.read_bytes()).hexdigest()!=cfg['sampleSha256']:raise ValueError('授权样本有变动')
    os.environ.update(HF_HUB_OFFLINE='1',TRANSFORMERS_OFFLINE='1',HF_HUB_DISABLE_TELEMETRY='1')
    from mlx_audio.tts.utils import load_model
    from mlx_audio.utils import load_audio
    import mlx.core as mx
    import numpy as np
    folder.mkdir(exist_ok=True,parents=True)
    engine=load_model(model_path=str(model))
    ref=load_audio(str(sample),sample_rate=engine.sample_rate)
    for i,text in enumerate(cfg['lines'],1):
        if not isinstance(text,str) or not text.strip() or len(text)>250:raise ValueError('录音语句无效')
        key=hashlib.sha256(json.dumps([cfg['scope'],cfg['sampleSha256'],cfg['transcript'],str(model),text,cfg.get('seed',47)],ensure_ascii=False).encode()).hexdigest()
        target=folder/(key+'.wav')
        if not target.exists():
            mx.random.seed(cfg.get('seed',47)+i)
            out=list(engine.generate(text=text,lang_code='Chinese',ref_audio=ref,ref_text=cfg['transcript'],
                 temperature=0.65,top_p=0.93,top_k=35,repetition_penalty=1.08,max_tokens=max(70,5*len(text)+20)))
            wav=np.concatenate([np.asarray(r.audio,dtype=np.float32).ravel() for r in out])
            if not np.isfinite(wav).all() or max(abs(wav))<0.005:raise ValueError('旁白数据无效')
            temp=target.with_suffix('.part')
            with wave.open(str(temp),'wb') as w:
                w.setparams((1,2,engine.sample_rate,0,'NONE','NONE'))
                w.writeframes((np.clip(wav,-1,1)*31000).astype('<i2').tobytes())
            temp.replace(target)
        with wave.open(str(target),'rb') as w:duration=w.getnframes()/w.getframerate()
        record=dict(sha256=hashlib.sha256(target.read_bytes()).hexdigest(),file=target.name,seconds=duration,
                    speakerSample=cfg['sampleSha256'],scope=cfg['scope'],line=text,local=True)
        (folder/f'line{i}.json').write_text(json.dumps(record,ensure_ascii=False))
        print(i,round(duration,2),target.name,flush=True)

if __name__=='__main__':
    os.umask(0o077)
    render(json.loads(Path(sys.argv[1]).read_text()),Path(sys.argv[2]))
