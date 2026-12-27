import hashlib
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import release_retention as rr


class Rotation(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.busy = set()
        mock = patch.object(rr, "open_files", return_value=self.busy)
        mock.start()
        self.addCleanup(mock.stop)
        self.jobs = {}
        self.archives = {}
        for build in (1, 10, 2):
            self.create(build)

    def create(self, build):
        job = self.root / "冷启动核查-1231" / str(build)
        self.jobs[build] = job
        job.mkdir(parents=True)
        path = self.root / f"Moirai-0.12.0-cold6.{build}-macOS.zip"
        self.archives[build] = path
        with zipfile.ZipFile(path, "x") as z:
            for name in ["moirai", "moirai-audible.zip", rr.APP + "/Contents/Info.plist",
                         rr.APP + "/Contents/MacOS/MoiraiCut",
                         rr.APP + "/Contents/_CodeSignature/CodeResources"]:
                z.writestr("Moirai/" + name, str(build))
        sha = hashlib.sha256(path.read_bytes()).hexdigest()
        (job / "发行校验.txt").write_text(f"{sha}  {path}\n")
        (job / "打包核验.log").write_text(rr.PACK + "\n")
        (job / "切换.log").write_text(rr.SWITCH + " 123\n")
        (job / "tests.log").write_text("OK\n")
        for folder in ["发行/Moirai", "解压验证/Moirai", "冷启动更新前运行包/Moirai-0.12.0"]:
            app = job / folder / rr.APP / "Contents"
            app.mkdir(parents=True)
            (app / "Info.plist").write_text("kit")
        (job / "冷启动更新前运行包/素材库-切换前.sqlite3").write_text("keep")

    def test_numeric_order_and_repeat(self):
        other = self.root / "Moirai-0.1.0-macOS.zip"
        other.touch()
        rr.prune(self.root)
        self.assertTrue(self.archives[1].exists())
        for _ in range(2):
            rr.prune(self.root, True, self.jobs[10])
        self.assertEqual(set(self.root.glob("*.zip")), {other, self.archives[2], self.archives[10]})
        self.assertTrue((self.jobs[10] / "冷启动更新前运行包/Moirai-0.12.0" / rr.APP).exists())
        self.assertFalse((self.jobs[2] / "冷启动更新前运行包/Moirai-0.12.0" / rr.APP).exists())
        self.assertFalse((self.jobs[1] / "解压验证/Moirai" / rr.APP).exists())
        self.assertEqual((self.jobs[1] / "冷启动更新前运行包/素材库-切换前.sqlite3").read_text(), "keep")

    def test_failed_job_does_not_displace_rollback(self):
        for log in ("打包核验.log", "切换.log", "tests.log"):
            p = self.jobs[10] / log
            old = p.read_text()
            p.write_text("failed")
            with self.assertRaises(ValueError):
                rr.prune(self.root, True, self.jobs[10])
            self.assertTrue(all(p.exists() for p in self.archives.values()))
            p.write_text(old)

    def test_corruption_stops_before_deletion(self):
        self.archives[2].write_bytes(b"broken")
        with self.assertRaises(ValueError):
            rr.prune(self.root, True)
        self.assertTrue(self.archives[1].exists())

    def test_busy_then_retry(self):
        self.busy.add(str(self.jobs[1] / "running"))
        rr.prune(self.root, True)
        self.assertTrue(self.archives[1].exists())
        self.busy.clear()
        rr.prune(self.root, True)
        self.assertFalse(self.archives[1].exists())

    def test_symlink_does_not_escape(self):
        src = self.jobs[1] / "发行"
        dest = self.root / "elsewhere"
        src.rename(dest)
        src.symlink_to(dest)
        rr.prune(self.root, True)
        self.assertTrue((dest / "Moirai" / rr.APP).exists())
        self.assertTrue(self.archives[1].exists())

    def test_repacked_archive_must_match_installed_and_previous(self):
        installed = self.root / "live"
        previous = self.jobs[10] / "冷启动更新前运行包/Moirai-0.12.0"
        for version, folder in [(10, installed), (2, previous)]:
            with zipfile.ZipFile(self.archives[version]) as archive:
                for member in archive.namelist():
                    p = folder / member.removeprefix("Moirai/")
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_bytes(archive.read(member))
        for folder in (installed, previous):
            p = folder / "moirai"
            old = p.read_bytes()
            p.write_text("different build")
            with self.assertRaises(ValueError):
                rr.prune(self.root, True, self.jobs[10], installed)
            self.assertTrue(self.archives[1].exists())
            p.write_bytes(old)
        rr.prune(self.root, True, self.jobs[10], installed)
        self.assertFalse(self.archives[1].exists())

    def test_lock(self):
        with self.assertRaises(BlockingIOError):
            with patch.object(rr, "open_files", side_effect=lambda: rr.prune(self.root, True)):
                rr.prune(self.root, True)
        self.assertTrue(self.archives[1].exists())


if __name__ == "__main__":
    unittest.main()
