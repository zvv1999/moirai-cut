import AppKit
import Foundation

// This launcher owns only the two processes it starts. It never stops a different installation.
final class Moirai: NSObject, NSApplicationDelegate {
    let fm = FileManager.default
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    let resources = Bundle.main.resourceURL!
    // The release check owns a fresh root and two temporary loopback ports.
    // A bad invocation must never fall through to the user's active library.
    static let isolated: (web:Int,library:Int,home:URL)? = {
        let args = CommandLine.arguments
        guard args.contains("--isolated-check") else { return nil }
        guard args.count == 4, args[1] == "--isolated-check",
              let web = Int(args[2]), let library = Int(args[3]), web != library,
              (49152...65535).contains(web), (49152...65535).contains(library) else { exit(64) }
        let home = FileManager.default.temporaryDirectory.appendingPathComponent("MoiraiCheck-" + UUID().uuidString)
        return (web, library, home)
    }()
    let home = Moirai.isolated?.home ?? FileManager.default.homeDirectoryForCurrentUser
    var base: String { "http://127.0.0.1:" + String(Self.isolated?.web ?? 3048) }
    var web: Process?
    var library: Process?
    var starting = false
    var ready = false
    var requested = "/footage?tab=understanding"
    var stopping = false
    var log: FileHandle?
    var support: URL { home.appendingPathComponent("Library/Application Support/Moirai Cut 47") }
    var projects: URL { support.appendingPathComponent("工程") }
    var mediaPair: String? {
        let override = ProcessInfo.processInfo.environment["MOIRAI_MEDIA_BIN"]
        let dirs = [override, home.path + "/.local/share/moirai-cut/bin", "/opt/homebrew/bin", "/usr/local/bin"].compactMap { $0 }
        return dirs.first { dir in
            ["ffmpeg","ffprobe"].allSatisfy { fm.isExecutableFile(atPath: dir + "/" + $0) }
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let menu = NSMenu()
        for (title, action) in [("打开 Moirai 素材库", #selector(showLibrary)), ("制作指南与口播估时", #selector(showGuide)), ("打开 Moirai 工程", #selector(showProjects)), ("显示工程文件夹", #selector(showFiles)), ("退出并停止本机服务", #selector(quit))] {
            let option = NSMenuItem(title: title, action: action, keyEquivalent: "")
            option.target = self
            menu.addItem(option)
        }
        item.menu = menu
        showLibrary()
        if Self.isolated != nil {
            // A closed verification pipe follows the same shutdown path as the menu.
            DispatchQueue.global().async {
                _ = FileHandle.standardInput.readData(ofLength: 1)
                DispatchQueue.main.async { self.quit() }
            }
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if Self.isolated == nil { showLibrary() }
        return true
    }

    @objc func showProjects() { start("/projects") }
    @objc func showLibrary() { start("/footage?tab=understanding") }
    @objc func showGuide() { start("/guide") }
    @objc func showFiles() { NSWorkspace.shared.open(projects) }
    @objc func quit() { NSApp.terminate(nil) }

    func applicationWillTerminate(_ notification: Notification) {
        stopping = true
        for p in [web, library] where p?.isRunning == true { p?.terminate() }
        try? log?.close()
    }

    var silentLaunch = CommandLine.arguments.contains("--background-once")
    func openPage() {
        if Self.isolated != nil { return }
        if silentLaunch { silentLaunch = false; return }
        let url = URL(string: base + requested)!
        openURL(url)
    }
    func openURL(_ url: URL) {
        if let chrome = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome") {
            NSWorkspace.shared.open([url], withApplicationAt: chrome, configuration: .init()) { _, err in
                if err != nil { NSWorkspace.shared.open(url) }
            }
        } else {
            NSWorkspace.shared.open(url)
        }
    }

    var engine: URL { resources.appendingPathComponent("engine/node_modules/@hypit/hypit/bin/hypit.mjs") }

    func fail(_ message: String) {
        starting = false
        ready = false
        item.button?.title = "Moirai · 制作 !"
        if Self.isolated != nil {
            FileHandle.standardError.write(Data((message+"\n").utf8))
            quit()
            return
        }
        let alert = NSAlert()
        alert.messageText = "Moirai Cut 未就绪"
        alert.informativeText = message
        alert.addButton(withTitle: "重试")
        alert.addButton(withTitle: "查看日志")
        alert.addButton(withTitle: "退出")
        NSApp.activate(ignoringOtherApps: true)
        switch alert.runModal() {
        case .alertFirstButtonReturn: start(requested)
        case .alertSecondButtonReturn: NSWorkspace.shared.open(support)
        default: quit()
        }
    }

    func start(_ path: String) {
        requested = path
        if starting { return }
        if ready && web?.isRunning == true && library?.isRunning == true { openPage(); return }
        starting = true
        item.button?.title = "Moirai · 制作 …"
        let bin = resources.appendingPathComponent("bin")
        let server = resources.appendingPathComponent("server")
        let config = support.appendingPathComponent("footage-runtime.json")
        let data = support.appendingPathComponent("footage")
        let logFile = support.appendingPathComponent("本机服务.log")
        let tool = { (name: String) in bin.appendingPathComponent(name).path }
        do {
            for folder in [support, data, projects] {
                try fm.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            }
            if log == nil {
                if !fm.fileExists(atPath: logFile.path) { fm.createFile(atPath: logFile.path, contents: nil, attributes: [.posixPermissions: 0o600]) }
                log = try FileHandle(forWritingTo: logFile)
                try log?.seekToEnd()
            }
            guard let pair = mediaPair else { fail("未找到 ffmpeg 和 ffprobe。请检查本机媒体工具。"); return }
            // Resolve the installed tools on each launch. Persist only stable names for new libraries.
            var ffmpeg = pair + "/ffmpeg", ffprobe = pair + "/ffprobe"
            if !fm.fileExists(atPath: config.path) {
                let json: [String: Any] = ["port":Self.isolated?.library ?? 4378, "dataDir":data.path, "ffmpeg":"ffmpeg", "ffprobe":"ffprobe"]
                try JSONSerialization.data(withJSONObject: json).write(to: config, options: .withoutOverwriting)
            } else if let saved = try JSONSerialization.jsonObject(with: Data(contentsOf: config)) as? [String: Any],
                      let fmPath = saved["ffmpeg"] as? String, let fpPath = saved["ffprobe"] as? String,
                      fmPath.hasPrefix("/"), fpPath.hasPrefix("/") {
                ffmpeg = fmPath
                ffprobe = fpPath
            }
            var env = Self.isolated == nil ? ProcessInfo.processInfo.environment : ["HOME":home.path,"TMPDIR":fm.temporaryDirectory.path]
            env.merge([
                "PATH": [bin.path,pair,"/opt/homebrew/bin","/usr/local/bin",home.path + "/.bun/bin","/usr/bin","/bin","/usr/sbin","/sbin"].joined(separator: ":"),
                "HOSTNAME":"127.0.0.1", "PORT":String(Self.isolated?.web ?? 3048), "NODE_ENV":"production",
                "NEXT_TELEMETRY_DISABLED":"1","NEXT_PUBLIC_SITE_URL":base,"NEXT_PUBLIC_OPENCUT_PROJECT_FILES":"1",
                "MOIRAI_HYPIT_CLI":engine.path,"MOIRAI_HYPIT_NODE":tool("node"),
                "MOIRAI_FOOTAGE_CONFIG":config.path,"MOIRAI_FOOTAGE_BIND":"127.0.0.1",
                "MOIRAI_PROJECTS_DIR":projects.path,"OPENCUT_PROJECTS_DIR":projects.path,
                "OPENCUT_REPO_ROOT":server.path,"OPENCUT_BASE_URL":base,
                "OPENCUT_CODEX_WORKSPACE_ROOT":projects.path,
                "OPENCUT_CODEX_APP_SERVER_URL":"ws://127.0.0.1:48721",
                "MOIRAI_PROJECT_EXPORT_BIN":tool("moirai-project-export"),
                "MOIRAI_AGENT_ANALYSIS_BIN":tool("moirai-agent-analysis"),
                "MOIRAI_INTERCHANGE_BIN":tool("moirai-interchange"),
                "FFMPEG_BIN":ffmpeg,"FFPROBE_BIN":ffprobe
            ]) { _, new in new }
            let model = support.appendingPathComponent("models/ggml-base-q5_1.bin").path
            if fm.isExecutableFile(atPath: "/opt/homebrew/bin/whisper-cli") && fm.fileExists(atPath: model) {
                if env["MOIRAI_WHISPER_CLI"] == nil { env["MOIRAI_WHISPER_CLI"] = "/opt/homebrew/bin/whisper-cli" }
                if env["MOIRAI_WHISPER_MODEL"] == nil { env["MOIRAI_WHISPER_MODEL"] = model }
            }
            if !fm.fileExists(atPath: engine.path) {
                env.removeValue(forKey: "MOIRAI_HYPIT_CLI")
                env.removeValue(forKey: "MOIRAI_HYPIT_APP")
            }
            func spawn(_ name: String, _ args: [String]) throws -> Process {
                let p = Process()
                p.executableURL = URL(fileURLWithPath: tool(name))
                p.arguments = args
                p.environment = env
                p.currentDirectoryURL = server
                p.standardInput = FileHandle.nullDevice
                p.standardOutput = log
                p.standardError = log
                p.terminationHandler = { [weak self] proc in
                    DispatchQueue.main.async {
                        guard let self, !self.stopping, proc === self.web || proc === self.library else { return }
                        self.ready = false
                        self.item.button?.title = "Moirai · 制作 !"
                    }
                }
                try p.run()
                return p
            }
            if library?.isRunning != true { library = try spawn("moirai-footage", []) }
            if web?.isRunning != true { web = try spawn("node", ["apps/web/server.js"]) }
            poll(0)
        } catch { fail(error.localizedDescription) }
    }

    func poll(_ attempt: Int) {
        guard !stopping else { return }
        guard web?.isRunning == true, library?.isRunning == true else {
            fail("编辑器或素材库进程已退出。请检查 3048 和 4378 端口是否被占用，已有进程不会被关闭。")
            return
        }
        guard attempt < 40 else { fail("等待本机编辑器和素材库响应超时，请检查日志。"); return }
        let endpoint = URL(string: base + "/api/footage/state")!
        let req = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1)
        URLSession.shared.dataTask(with: req) { data, response, _ in
            let valid = (response as? HTTPURLResponse)?.statusCode == 200 && data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }?["runtime"] != nil
            DispatchQueue.main.async {
                guard !self.stopping else { return }
                if valid && self.web?.isRunning == true && self.library?.isRunning == true {
                    self.starting = false
                    self.ready = true
                    self.item.button?.title = "Moirai · 制作"
                    self.openPage()
                } else {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { self.poll(attempt + 1) }
                }
            }
        }.resume()
    }
}

let app = NSApplication.shared
let owner = Moirai()
app.setActivationPolicy(.accessory)
app.delegate = owner
app.run()
