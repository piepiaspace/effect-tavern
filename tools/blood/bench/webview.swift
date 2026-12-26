// The page in a real WKWebView: `swift webview.swift page.html` prints what the page reports.
import AppKit
import WebKit

final class Report: NSObject, WKScriptMessageHandler {
  func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage) {
    print(message.body)
    exit((message.body as? String)?.hasPrefix("FAILED") == false ? 0 : 1)
  }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let config = WKWebViewConfiguration()
config.userContentController.add(Report(), name: "report")
let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 600), styleMask: [.titled], backing: .buffered, defer: false)
let view = WKWebView(frame: window.contentView!.bounds, configuration: config)
window.contentView!.addSubview(view)
window.orderFrontRegardless()
let page = URL(fileURLWithPath: CommandLine.arguments[1])
view.loadFileURL(page, allowingReadAccessTo: page.deletingLastPathComponent())
DispatchQueue.main.asyncAfter(deadline: .now() + 240) { print("FAILED timed out"); exit(1) }
app.run()
