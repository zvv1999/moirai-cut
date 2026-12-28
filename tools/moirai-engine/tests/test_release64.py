import json
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from cut_io import HZ
from production_audio import inspect, validate
from production_resilience import exclusive, finish_revision, retry
from release_check import entries, package
from production_version import COLD
from production_verify import collect_files


def signal(*chunks):
    levels = [db for count, db in chunks for _ in range(count)]
    return dict(windows=levels, samples=len(levels)*400, stepMs=50)


class Narration(unittest.TestCase):
    cuts = [dict(startTicks=i*HZ, durationTicks=HZ) for i in range(3)]

    def test_middle_silence_even_when_whole_program_is_loud(self):
        s = signal((32,-16),(73,-80),(32,-16))
        self.assertEqual(inspect(s)['longestGapMs'],3650)
        with self.assertRaisesRegex(ValueError,'3650'):
            validate(s,self.cuts)

    def test_prefix_and_tail_and_threshold(self):
        for run in [signal((31,-70),(60,-10)),signal((60,-10),(31,-70))]:
            with self.assertRaisesRegex(ValueError,'连续静音'):
                validate(run,self.cuts)
        self.assertEqual(validate(signal((60,-22),(30,-60)),self.cuts)['longestGapMs'],1500)

    def test_a_missing_short_line_cannot_pass_global_activity(self):
        with self.assertRaisesRegex(ValueError,'第 2 镜'):
            validate(signal((20,-20),(20,-70),(20,-22)),self.cuts)

    def test_cross_cut_silence_is_measured_on_final_audio(self):
        cuts=[dict(startTicks=0,durationTicks=HZ*2),dict(startTicks=HZ*2,durationTicks=HZ*2)]
        with self.assertRaisesRegex(ValueError,'连续静音'):
            validate(signal((24,-22),(32,-60),(24,-22)),cuts)

    def test_spoken_shots_are_accepted(self):
        self.assertEqual(validate(signal((57,-32),(3,-70)),self.cuts)['shotActivity'],[1,1,.85])


class Recovery(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.work=Path(self.tmp.name)

    def test_editor_load_timeout_retries_delivery_only_once(self):
        attempts=[]
        def render():
            attempts.append(1)
            raise ValueError('视频处理失败: 编辑器未能加载指定工程')
        for stage,expected in [('deliver',2),('assemble',1)]:
            attempts.clear()
            with self.assertRaisesRegex(ValueError,'未能加载指定工程'):
                retry(stage,render,self.work,delays=(0,0,0))
            self.assertEqual(len(attempts),expected)

    def test_retry_exhaustion_preserves_error_and_logs_attempts(self):
        count=[]
        def job():
            count.append('read')
            raise ValueError('ECONNRESET')
        with self.assertRaisesRegex(ValueError,'ECONNRESET'):
            retry('catalog',job,self.work,delays=(0,0))
        self.assertEqual(len(count),3)
        lines=(self.work/'recovery.jsonl').read_text().splitlines()
        self.assertEqual([json.loads(v)['retry'] for v in lines],[1,2])

    def test_deterministic_errors_do_not_retry(self):
        for failure in (PermissionError('access denied'),ValueError('证据已改变')):
            def job():
                raise failure
            with self.assertRaises(type(failure)):
                retry('bad',job,self.work,delays=(0,))
        self.assertFalse((self.work/'recovery.jsonl').exists())

    def test_same_directory_lock_released_after_failure(self):
        with exclusive(self.work):
            with self.assertRaisesRegex(ValueError,'正在执行'):
                with exclusive(self.work):
                    self.fail('second writer')
        with exclusive(self.work):
            self.assertTrue(self.work.is_dir())

    def test_cold_restart_budget_and_real_cli_message(self):
        from production_resilience import transient
        import inspect as signature
        waits = signature.signature(retry).parameters['delays'].default
        self.assertEqual(waits,(1,3,8,12))
        self.assertTrue(transient(ValueError('无法连接当前版本的 Moirai 服务，请打开同一目录中的应用并检查本机服务。')))
        self.assertFalse(transient(ValueError('已切换素材库')))

    def test_never_adopt_a_new_revision_on_resume(self):
        t=dict(id='task',projectId='x',projectRevision=1,revision=3)
        with self.assertRaisesRegex(ValueError,'工程修订'):
            finish_revision(t,lambda:dict(t,projectRevision=2),self.fail,self.fail,self.work)

    def test_lost_replies_do_not_repeat_writes(self):
        state=dict(id='task',revision=1,status='ready')
        history=[]
        def assemble(live):
            history.append('assemble')
            state.update(projectId='pid',projectRevision=1,revision=3,status='editable')
            raise ConnectionResetError()
        def deliver(live,pid,rev):
            history.append('deliver')
            state.update(delivery=dict(projectRevision=rev),revision=4,status='delivered')
            raise TimeoutError()
        for _ in range(2):
            _,final=finish_revision(state.copy(),state.copy,assemble,deliver,self.work)
            self.assertEqual(final['status'],'delivered')
        self.assertEqual(history,['assemble','deliver'])

    def test_revision_change_stops_before_render(self):
        state=dict(id='task',revision=1,status='ready')
        def assemble(live):
            state.update(projectId='pid',projectRevision=2,revision=3,status='editable')
            return dict(projectId='pid',revision=1)
        with self.assertRaisesRegex(ValueError,'工程修订'):
            finish_revision(state.copy(),state.copy,assemble,self.fail,self.work)

    def test_delivery_cannot_replace_a_different_file(self):
        src=self.work/'source'
        src.write_bytes(b'approved')
        dest=self.work/'dest'
        args=dict(mode='script',mp4=str(src),zip=str(src))
        collect_files(args,dest,None)
        (dest/'03 品牌新脚本.mp4').write_bytes(b'edited')
        with self.assertRaisesRegex(ValueError,'已有不同版本'):
            collect_files(args,dest,None)
        self.assertEqual((dest/'03 品牌新脚本.mp4').read_bytes(),b'edited')

    def test_agent_zip_is_deterministic_and_uses_root_members(self):
        second=self.work/'b'
        second.mkdir()
        for folder in [self.work,second]:
            package(folder)
        name='moirai-audible.zip'
        self.assertEqual((second/name).read_bytes(),(self.work/name).read_bytes())
        with zipfile.ZipFile(self.work/name) as z:
            self.assertEqual(set(z.namelist()),{'SKILL.md','配置.md'})
            for k,v in entries().items():
                self.assertEqual(z.read(k),v)
                self.assertIn('双输入更新 '+COLD+'，',v.decode())


if __name__=='__main__':
    unittest.main()
