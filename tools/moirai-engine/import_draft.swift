// Native macOS importer. The app contains only a checked draft and its own media.
import Foundation
import AppKit
import CryptoKit

typealias Object = [String:Any]
let fm = FileManager.default
struct Failure: LocalizedError {
    let text: String
    var errorDescription: String? { text }
    init(_ t:String) {text=t}
}
func verify(_ ok: Bool, _ text:String) throws {
    if !ok {throw Failure(text)}
}
func json(_ path:URL) throws -> Object {
    guard let obj=try JSONSerialization.jsonObject(with:Data(contentsOf:path)) as? Object
    else { throw Failure("无法读取工程描述。") }
    return obj
}
func hash(_ u:URL) throws -> String {
    let file=try FileHandle(forReadingFrom:u)
    defer {try? file.close()}
    var h=SHA256()
    while let d=try file.read(upToCount:1024*1024), !d.isEmpty { h.update(data:d) }
    return h.finalize().map{String(format:"%02x",$0)}.joined()
}
func put(_ obj:Object,_ u:URL) throws {
    try JSONSerialization.data(withJSONObject:obj,options:[.withoutEscapingSlashes]).write(to:u,options:.atomic)
}
func regular(_ u:URL) throws -> Bool {
    let v=try u.resourceValues(forKeys:[.isRegularFileKey,.isSymbolicLinkKey])
    return v.isRegularFile == true && v.isSymbolicLink != true
}
func safeDir(_ u:URL) -> Bool {
    guard let v=try? u.resourceValues(forKeys:[.isDirectoryKey,.isSymbolicLinkKey]) else {return false}
    return v.isDirectory == true && v.isSymbolicLink != true
}
func alert(_ title:String,_ detail:String,_ choices:[String]) -> Int {
    let box=NSAlert()
    box.messageText=title;box.informativeText=detail
    for s in choices {box.addButton(withTitle:s)}
    NSApp.activate(ignoringOtherApps:true)
    return box.runModal().rawValue-NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
}

import UniformTypeIdentifiers
import ApplicationServices

func readZIP(_ file:URL,_ folder:URL) throws -> (String,Set<String>) {
    try verify(try regular(file),"请选择原始 ZIP 文件。")
    guard let reader=archive_read_new() else {throw Failure("无法读取压缩包。")}
    defer {archive_read_free(reader)}
    try verify(archive_read_support_format_zip(reader)==0 &&
        archive_read_open_filename(reader,file.path,65536)==0,"请使用Moirai 导出的剪映工程 ZIP。")
    let pattern=#"^(draft_content\.json|draft_info\.json|draft_meta_info\.json|source-project\.json|source-media-index\.json|export-report\.json|README\.txt|subtitles\.srt|draft_cover\.jpg|media/[A-Za-z0-9_-]{1,150}\.(mp4|wav|m4a|mov|jpeg|png|jpg|mp3|webp))$"#
    var copied=Set<String>()
    var name=""
    var bytes:Int64=0
    let free=(try fm.attributesOfFileSystem(forPath:folder.path)[.systemFreeSize] as? NSNumber)?.int64Value ?? 0
    var buf=[UInt8](repeating:0,count:1024*1024)
    while true {
        var entry:OpaquePointer?
        let result=archive_read_next_header(reader,&entry)
        if result==1 {break}
        guard result==0,let e=entry,let raw=archive_entry_pathname_utf8(e) ?? archive_entry_pathname(e),
              let full=String(validatingUTF8:raw) else {throw Failure("ZIP 内容不完整或文件名不可读。")}
        if full=="media/" && archive_entry_filetype(e)==0o040000 && archive_entry_size(e)==0 {continue}
        let rel=full
        let title=file.deletingPathExtension().lastPathComponent
        if name.isEmpty {name=title}
        let invalid=CharacterSet.controlCharacters.union(CharacterSet(charactersIn:"/\\:"))
        try verify(name==title && !name.isEmpty && !name.hasPrefix(".") && name.utf8.count<=200 &&
            name.rangeOfCharacter(from:invalid)==nil && rel.range(of:pattern,options:.regularExpression) != nil &&
            !rel.contains("\n") && !rel.contains("\r") && !copied.contains(rel) && copied.count<20000 &&
            archive_entry_filetype(e)==0o100000 && archive_entry_symlink(e)==nil &&
            archive_entry_hardlink(e)==nil && archive_entry_is_encrypted(e)==0,"工程包包含错误的路径或不支持的内容。")
        let size=archive_entry_size(e)
        try verify(size>=0 && size <= (rel.hasPrefix("media/") ? 32*1024*1024*1024 : 32*1024*1024),
                   "包内文件大小异常。")
        bytes+=size
        try verify(bytes+100*1024*1024<free && bytes<64*1024*1024*1024,"草稿盘可用空间不足或压缩包过大。")
        let target=folder.appendingPathComponent(rel)
        try fm.createDirectory(at:target.deletingLastPathComponent(),withIntermediateDirectories:true)
        try verify(fm.createFile(atPath:target.path,contents:nil),"无法写入草稿。")
        let h=try FileHandle(forWritingTo:target)
        defer {try? h.close()}
        var received:Int64=0
        while true {
            let n=buf.withUnsafeMutableBytes{a in archive_read_data(reader,a.baseAddress,a.count)}
            if n==0 {break}
            try verify(n>0 && received+Int64(n)<=size,"ZIP 校验未通过。")
            try h.write(contentsOf:Data(buf.prefix(n)))
            received+=Int64(n)
        }
        try verify(received==size,"工程文件不完整。")
        copied.insert(rel)
    }
    try verify(Set(["draft_content.json","draft_info.json","draft_meta_info.json","source-project.json","export-report.json"]).isSubset(of:copied),
               "请使用Moirai 原始导出的剪映工程 ZIP，不要使用 Skill 安装包或重新压缩的文件。")
    return (name,copied)
}

func validate(_ folder:URL,_ files:Set<String>) throws -> (Object,Object) {
    let doc=try json(folder.appendingPathComponent("draft_content.json"))
    let info=try json(folder.appendingPathComponent("draft_info.json"))
    let meta=try json(folder.appendingPathComponent("draft_meta_info.json"))
    let native=try json(folder.appendingPathComponent("source-project.json"))
    guard let old=meta["draft_fold_path"] as? String, !old.isEmpty,
          let materials=doc["materials"] as? Object, let tracks=doc["tracks"] as? [Object],
          let scenes=native["scenes"] as? [Object], !scenes.isEmpty,
          let identity=doc["id"] as? String, identity==meta["draft_id"] as? String,
          let length=(doc["duration"] as? NSNumber)?.int64Value, length>0,
          NSDictionary(dictionary:doc).isEqual(to:info) else {throw Failure("两份工程描述不完整或不匹配。")}
    var all=Set<String>(), used=Set<String>()
    for key in ["videos","audios","texts"] {
        guard let rows=materials[key] as? [Object] else {throw Failure("缺少素材表。")}
        for m in rows {
            guard let id=m["id"] as? String, !id.isEmpty, all.insert(id).inserted else {throw Failure("素材 ID 错误。")}
            if key=="texts"{continue}
            guard let path=m["path"] as? String, path.hasPrefix(old+"/media/") else {throw Failure("不接受外部素材。")}
            let rel=String(path.dropFirst(old.count+1))
            try verify(files.contains(rel) && (try regular(folder.appendingPathComponent(rel))),"工程缺少媒体。")
            used.insert(rel)
        }
    }
    try verify(!used.isEmpty && used==Set(files.filter{$0.hasPrefix("media/")}),"媒体不完整或存在额外内容。")
    for t in tracks {
        guard let segments=t["segments"] as? [Object] else {throw Failure("轨道无效。")}
        for s in segments {
            guard let id=s["material_id"] as? String,all.contains(id),
              let range=s["target_timerange"] as? Object,
              let d=(range["duration"] as? NSNumber)?.int64Value,d>0,d<=length,
              let a=(range["start"] as? NSNumber)?.int64Value,a>=0,a<=length-d+2
              else {throw Failure("时间线超界或素材引用无效。")}
        }
    }
    return (doc,meta)
}

func install(_ root:URL,_ zip:URL) throws -> URL {
    try verify(safeDir(root) && !fm.fileExists(atPath:root.appendingPathComponent("draft_content.json").path),
               "请选择剪映设置中的草稿根目录，不能选单个工程。")
    let digest=try hash(zip)
    let marker=".moirai-source"
    for existing in try fm.contentsOfDirectory(at:root,includingPropertiesForKeys:nil,options:[.skipsHiddenFiles])
        where existing.lastPathComponent.hasSuffix("-"+String(digest.prefix(8))) && safeDir(existing) {
        let origin=existing.appendingPathComponent(marker)
        if (try? regular(origin))==true, (try? String(contentsOf:origin,encoding:.utf8))==digest,
           fm.fileExists(atPath:existing.appendingPathComponent("draft_meta_info.json").path) {return existing}
    }
    let id=UUID().uuidString
    let tmp=root.appendingPathComponent(".import-"+id,isDirectory:true)
    try fm.createDirectory(at:tmp,withIntermediateDirectories:false)
    defer {if fm.fileExists(atPath:tmp.path) {try? fm.removeItem(at:tmp)}}
    let (title,files)=try readZIP(zip,tmp)
    var (doc,meta)=try validate(tmp,files)
    let name=title+"-"+String(digest.prefix(8))
    let target=root.appendingPathComponent(name,isDirectory:true)
    try verify(!fm.fileExists(atPath:target.path),"已有同名草稿且来源不同，已保留现有草稿。")
    guard var mats=doc["materials"] as? Object, var groups=meta["draft_materials"] as? [Object],
          let old=meta["draft_fold_path"] as? String else {throw Failure("工程结构不受支持。")}
    func rebase(_ row:Object,_ key:String) throws -> Object {
        var next=row
        guard let path=row[key] as? String,path.hasPrefix(old+"/media/") else {throw Failure("引用了外部素材。")}
        let rel=String(path.dropFirst(old.count+1))
        try verify(files.contains(rel),"工程缺少媒体。")
        next[key]=target.appendingPathComponent(rel).path
        return next
    }
    for key in ["videos","audios"] {
        guard let rows=mats[key] as? [Object] else {throw Failure("素材表错误。")}
        mats[key]=try rows.map{try rebase($0,"path")}
    }
    for i in groups.indices {
        guard let rows=groups[i]["value"] as? [Object] else {throw Failure("媒体表错误。")}
        groups[i]["value"]=try rows.map{try rebase($0,"file_Path")}
    }
    doc["id"]=id;doc["name"]=name;doc["materials"]=mats
    meta["draft_id"]=id;meta["draft_name"]=name;meta["draft_materials"]=groups
    meta["draft_root_path"]=root.path;meta["draft_fold_path"]=target.path
    meta["draft_cover"]=files.contains("draft_cover.jpg") ? "draft_cover.jpg" : ""
    let now=Int64(Date().timeIntervalSince1970*1_000_000)
    meta["tm_draft_create"]=now;meta["tm_draft_modified"]=now
    for file in ["draft_content.json","draft_info.json"] {try put(doc,tmp.appendingPathComponent(file))}
    try put(meta,tmp.appendingPathComponent("draft_meta_info.json"))
    try digest.write(to:tmp.appendingPathComponent(marker),atomically:true,encoding:.utf8)
    try verify(try hash(zip)==digest,"压缩包读取时被修改。")
    try fm.moveItem(at:tmp,to:target)
    return target
}

func pickRoot() throws -> URL? {
    let usual=fm.homeDirectoryForCurrentUser.appendingPathComponent("Movies/JianyingPro/User Data/Projects/com.lveditor.draft",isDirectory:true)
    if safeDir(usual),let meta=try? json(usual.appendingPathComponent("root_meta_info.json")),
       let location=meta["root_path"] as? String,URL(fileURLWithPath:location).standardizedFileURL.path==usual.standardizedFileURL.path,
       !NSEvent.modifierFlags.contains(.option) {return usual}
    let p=NSOpenPanel()
    p.message="选择剪映设置中显示的本地草稿根目录。"
    p.canChooseDirectories=true;p.canChooseFiles=false;p.canCreateDirectories=false;p.allowsMultipleSelection=false
    p.prompt="导入此处"
    return p.runModal() == .OK ? p.url : nil
}

func findClient() -> URL? {
    let id="com.lemon.lvpro"
    let running=NSRunningApplication.runningApplications(withBundleIdentifier:id).compactMap{$0.bundleURL}
    let registered=[NSWorkspace.shared.urlForApplication(withBundleIdentifier:id)].compactMap{$0}
    let paths=running+[URL(fileURLWithPath:"/Applications/VideoFusion-macOS.app")]+registered
    return paths.first{Bundle(url:$0)?.bundleIdentifier==id && !$0.path.contains("/Contents/Frameworks/")}
}

final class Receiver:NSObject, NSApplicationDelegate {
    var sources:[URL]=[]
    var started=false
    func application(_ application:NSApplication,open urls:[URL]) {
        sources+=urls.filter{$0.isFileURL}
    }
    func applicationDidFinishLaunching(_ notification:Notification) {
        DispatchQueue.main.asyncAfter(deadline:.now()+0.25){ self.run() }
    }
    func run() {
        if started{return}
        started=true
        NSApp.activate(ignoringOtherApps:true)
        if sources.isEmpty, let parent=Bundle.main.bundleURL.deletingLastPathComponent() as URL? {
            let zip=parent.appendingPathComponent(Bundle.main.bundleURL.deletingPathExtension().lastPathComponent+".zip")
            if (try? regular(zip))==true {sources=[zip]}
        }
        if sources.isEmpty {
            let p=NSOpenPanel()
            p.message="选择Moirai 导出的一个或多个剪映工程 ZIP，无需解压。"
            p.allowedContentTypes=[.zip];p.allowsMultipleSelection=true;p.canChooseDirectories=false
            p.prompt="导入剪映"
            if p.runModal() != .OK {NSApp.terminate(nil);return}
            sources=p.urls
        }
        do {
            guard let root=try pickRoot() else {NSApp.terminate(nil);return}
            var done=[URL](),failures=[String]()
            for f in sources {
                do {done.append(try install(root,f))}
                catch {failures.append(f.lastPathComponent+"  "+error.localizedDescription)}
            }
            if !failures.isEmpty{_=alert("下列 ZIP 未能导入",failures.joined(separator:"\n"),["好"])}
            guard let first=done.first else {NSApp.terminate(nil);return}
            guard let app=findClient() else {
                _=alert("已还原草稿，未找到剪映专业版",done.map{$0.lastPathComponent}.joined(separator:"\n")+"\n\n"+root.path,["好"])
                NSApp.terminate(nil);return
            }
            NSWorkspace.shared.openApplication(at:app,configuration:NSWorkspace.OpenConfiguration()){client,error in
                // Launch Services can invoke the completion on a background queue.
                DispatchQueue.main.async {
                    if let client=client, error == nil {
                        client.activate(options:[.activateAllWindows])
                    } else {
                        _=alert("草稿已还原，剪映未启动",first.path+"\n"+(error?.localizedDescription ?? "请手动打开剪映专业版。"),["好"])
                    }
                    NSApp.terminate(nil)
                }
            }
        } catch {
            _=alert("无法导入",error.localizedDescription,["好"])
            NSApp.terminate(nil)
        }
    }
}
if CommandLine.arguments.count>=4 && CommandLine.arguments[1]=="--test-import" {
    do {
        let root=URL(fileURLWithPath:CommandLine.arguments[2],isDirectory:true)
        try verify(root.lastPathComponent.hasPrefix("test-draft-") && safeDir(root),"测试需要隔离目录。")
        for path in CommandLine.arguments.dropFirst(3){print(try install(root,URL(fileURLWithPath:path)).path)}
    } catch {FileHandle.standardError.write(Data(error.localizedDescription.utf8));exit(1)}
} else {
    let app=NSApplication.shared
    let receiver=Receiver()
    app.delegate=receiver
    app.setActivationPolicy(.regular)
    app.run()
}
