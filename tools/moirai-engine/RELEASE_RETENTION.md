# Moirai macOS 本地版本保留

在 moirai-cut 工作树中运行。默认读取仓库上一级的本地发布目录。只处理该目录中带版本号的 Moirai macOS ZIP 和对应验收批次内指定的应用副本。

## 构建和验收

stage-mac.sh 为本次构建创建临时 Cargo 目标目录和 npm 下载缓存。脚本退出时一并清理。开发目录中的 target、Next.js 工作区以及最终输出由各自流程管理。强制终止进程可能留下临时目录。

每个批次使用新的验收目录 Q，沿用 Moirai-版本-验收、Moirai-版本-正式验收或冷启动核查-日期/批次。保存发行校验.txt（首行采用 shasum -a 256 和绝对路径）、打包核验.log 或 pack.log、切换.log 或 switch.log。冷启动批次另存 tests.log。沿用现有脚本的 PASS 记录和测试 OK 行。两个阶段的标准输出直接重定向到对应日志，避免混入其他输出。

当前冷启动脚本在打包和切换各自成功后调用清理，结果记入版本清理.log。新增独立流水线时，把下面的命令接到验收成功分支，并将清理异常与安装回滚分开处理。

```sh
python3 -B tools/moirai-engine/release_retention.py --apply --accepted "$Q" --installed "$HOME/Moirai"
```

去掉 --apply 可以预览。--root 可指定另一个本地发布目录。不要将 --installed 指向测试目录之外的非目标应用。安装目录只读。

## 轮换规则

按主版本、次版本、补丁和 cold 数字序号排序，例如 cold6.10 高于 cold6.9。保留最高的两个通过验收的版本。当前批次的切换前运行包对应上一个版本。自动入口比对两份 ZIP 和本机各自的启动器、技能包、主程序与签名资源清单。若不匹配，先检查批次和安装状态，再重新执行预览。

旧批次只清理验收目录中发行、解压验证和回退位置的 Moirai Cut.app 及对应的过期 ZIP。保留数据库快照、配置、素材、工程、验收记录。没有成功凭据的文件、失败任务和仍有进程占用的目录会保留。目录锁冲突、校验不通过或版本不明确时，先处理冲突再重试。

```sh
python3 -B -m unittest discover -s tools/moirai-engine/tests
```
