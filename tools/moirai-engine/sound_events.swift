// Offline audio only. No picture frames, Vision or network calls.
import Foundation
import SoundAnalysis
import CoreMedia

struct Event: Codable {
    let startTicks: Int64
    let endTicks: Int64
    let label: String
    let confidence: Double
}

final class Collector: NSObject, SNResultsObserving {
    var rows = [Event]()
    var failure: Error?
    func request(_ request: SNRequest, didProduce result: SNResult) {
        guard let r = result as? SNClassificationResult else { return }
        let from = CMTimeConvertScale(r.timeRange.start, timescale: 120000, method: .default)
        let to = CMTimeConvertScale(r.timeRange.end, timescale: 120000, method: .default)
        for item in r.classifications.prefix(3) {
            rows.append(Event(startTicks: from.value, endTicks: to.value, label: item.identifier, confidence: item.confidence))
        }
    }
    func request(_ request: SNRequest, didFailWithError error: Error) {
        failure = error
    }
}

do {
    let request = try SNClassifySoundRequest(classifierIdentifier: .version1)
    request.overlapFactor = 0.75
    request.windowDuration = CMTime(seconds: 0.975, preferredTimescale: 48000)
    if CommandLine.arguments.count == 1 {
        print(request.knownClassifications.joined(separator: " "))
    }
    for name in CommandLine.arguments.dropFirst() {
        let analyzer = try SNAudioFileAnalyzer(url: URL(fileURLWithPath: name))
        let observer = Collector()
        try analyzer.add(request, withObserver: observer)
        analyzer.analyze()
        if let failure = observer.failure { throw failure }
        print(String(decoding: try JSONEncoder().encode(observer.rows), as: UTF8.self))
    }
} catch {
    FileHandle.standardError.write(Data("声音事件分析失败 \(error)".utf8))
    exit(1)
}
