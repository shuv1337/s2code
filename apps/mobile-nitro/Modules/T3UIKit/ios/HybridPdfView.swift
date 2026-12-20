internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import PDFKit
internal import UIKit

final class HybridPdfView: HybridPdfViewSpec {
  typealias AllowedChildrenType = Never

  let view = PdfHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var url: String = ""
  var password: String = ""
  var initialPage: Double = 1

  private var loadedURL = ""
  private var appliedPassword = ""

  func afterUpdate() throws {
    if url != loadedURL {
      loadedURL = url
      appliedPassword = password
      view.load(urlString: url, password: password, initialPage: Int(initialPage))
    } else if password != appliedPassword {
      appliedPassword = password
      view.unlock(password: password, initialPage: Int(initialPage))
    }
  }

  func setOnLoadEnd(listener: (any Callback<(Double), Void>)?) throws {
    view.onLoadEnd = listener
  }

  func setOnPasswordRequired(listener: (any Callback<(Bool), Void>)?) throws {
    view.onPasswordRequired = listener
  }

  func setOnError(listener: (any Callback<(String), Void>)?) throws {
    view.onError = listener
  }

  func setOnLinkPress(listener: (any Callback<(String), Void>)?) throws {
    view.onLinkPress = listener
  }
}

final class PdfHostView: UIView, PDFViewDelegate {
  private let pdfView = PDFView()
  private var downloadTask: URLSessionDownloadTask?
  /// PDFKit reads a URL-backed document lazily, so its downloaded copy lives as long as it does.
  private var downloadedFile: URL?
  private var lockedDocument: PDFDocument?
  private var loadGeneration: UInt64 = 0

  var onLoadEnd: (any Callback<(Double), Void>)?
  var onPasswordRequired: (any Callback<(Bool), Void>)?
  var onError: (any Callback<(String), Void>)?
  var onLinkPress: (any Callback<(String), Void>)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    pdfView.autoScales = true
    pdfView.displayMode = .singlePageContinuous
    pdfView.displayDirection = .vertical
    pdfView.backgroundColor = .clear
    pdfView.delegate = self
    addSubview(pdfView)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  deinit {
    downloadTask?.cancel()
    if let downloadedFile { try? FileManager.default.removeItem(at: downloadedFile) }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    pdfView.frame = bounds
  }

  func load(urlString: String, password: String, initialPage: Int) {
    downloadTask?.cancel()
    downloadTask = nil
    lockedDocument = nil
    pdfView.document = nil
    discardDownloadedFile()
    loadGeneration &+= 1
    let generation = loadGeneration

    guard !urlString.isEmpty, let url = URL(string: urlString) else { return }

    if url.isFileURL {
      openDocument(url: url, password: password, initialPage: initialPage)
      return
    }

    // Stream to disk instead of buffering: attachments can be up to 2 GiB.
    let task = URLSession.shared.downloadTask(with: url) { [weak self] location, response, error in
      // The system deletes `location` when this handler returns, so claim it first.
      var claimed: URL?
      if let location, error == nil {
        let destination = FileManager.default.temporaryDirectory
          .appendingPathComponent("t3pdf-\(UUID().uuidString).pdf")
        if (try? FileManager.default.moveItem(at: location, to: destination)) != nil {
          claimed = destination
        }
      }
      DispatchQueue.main.async {
        guard let self, self.loadGeneration == generation else {
          if let claimed { try? FileManager.default.removeItem(at: claimed) }
          return
        }
        if let error = error as NSError?, error.code == NSURLErrorCancelled { return }
        if let http = response as? HTTPURLResponse, http.statusCode >= 400 {
          if let claimed { try? FileManager.default.removeItem(at: claimed) }
          self.onError?.callAndForget("HTTP \(http.statusCode)")
          return
        }
        guard let claimed, error == nil else {
          self.onError?.callAndForget(error?.localizedDescription ?? "Could not download PDF.")
          return
        }
        self.downloadedFile = claimed
        self.openDocument(url: claimed, password: password, initialPage: initialPage)
      }
    }
    downloadTask = task
    task.resume()
  }

  private func discardDownloadedFile() {
    guard let downloadedFile else { return }
    self.downloadedFile = nil
    try? FileManager.default.removeItem(at: downloadedFile)
  }

  func unlock(password: String, initialPage: Int) {
    guard let document = lockedDocument else { return }
    guard !password.isEmpty else {
      onPasswordRequired?.callAndForget(false)
      return
    }
    if document.unlock(withPassword: password) {
      lockedDocument = nil
      present(document: document, initialPage: initialPage)
    } else {
      onPasswordRequired?.callAndForget(true)
    }
  }

  private func openDocument(url: URL, password: String, initialPage: Int) {
    guard let document = PDFDocument(url: url) else {
      onError?.callAndForget("The PDF could not be opened. It may be damaged.")
      return
    }
    if document.isLocked {
      if !password.isEmpty && document.unlock(withPassword: password) {
        present(document: document, initialPage: initialPage)
      } else {
        lockedDocument = document
        onPasswordRequired?.callAndForget(!password.isEmpty)
      }
      return
    }
    present(document: document, initialPage: initialPage)
  }

  private func present(document: PDFDocument, initialPage: Int) {
    pdfView.document = document
    pdfView.autoScales = true
    let count = document.pageCount
    if count > 0 {
      let targetIndex = max(0, min(count - 1, initialPage - 1))
      if let page = document.page(at: targetIndex) {
        pdfView.go(to: page)
      }
    }
    onLoadEnd?.callAndForget(Double(count))
  }

  func pdfViewWillClick(onLink sender: PDFView, with url: URL) {
    if let onLinkPress {
      onLinkPress.callAndForget(url.absoluteString)
      return
    }
    if let scheme = url.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme) {
      UIApplication.shared.open(url)
    }
  }
}
