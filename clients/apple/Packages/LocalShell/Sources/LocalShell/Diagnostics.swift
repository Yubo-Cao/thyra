import Darwin
import Foundation

struct ShellFailure: LocalizedError, CustomStringConvertible, Sendable {
  var errorDescription: String? { printable(description) }
  let description: String
  let number: Int32?
  let path: String?

  init(_ message: String) {
    description = message
    number = nil
    path = nil
  }

  init(errno number: Int32, path: String) {
    self.number = number
    self.path = path
    description = "\(path): \(String(cString: strerror(number)))"
  }
}

/// The only conversion from arbitrary errors (including host callbacks) to terminal text.
/// Foundation userInfo and arbitrary Error descriptions can contain host paths and debug dumps.
func shellMessage(_ error: any Error) -> String {
  if let failure = error as? ShellFailure { return printable(failure.description) }
  if let syntax = error as? SyntaxIssue { return "syntax error: " + printable(syntax.description) }
  if error is DecodingError || error is EncodingError { return "Invalid data" }
  if error is CancellationError { return "Interrupted" }
  if error is BrokenPipe { return "Broken pipe" }
  let ns = error as NSError
  let number: Int32
  switch ns.domain {
  case NSPOSIXErrorDomain:
    number = Int32(exactly: ns.code) ?? EIO
  case NSCocoaErrorDomain:
    if let cause = ns.userInfo[NSUnderlyingErrorKey] as? NSError, cause.domain == NSPOSIXErrorDomain
    {
      number = Int32(exactly: cause.code) ?? EIO
    } else {
      switch CocoaError.Code(rawValue: ns.code) {
      case .fileNoSuchFile, .fileReadNoSuchFile: number = ENOENT
      case .fileReadNoPermission, .fileWriteNoPermission: number = EACCES
      case .fileWriteFileExists: number = EEXIST
      case .fileWriteOutOfSpace: number = ENOSPC
      case .fileWriteVolumeReadOnly: number = EROFS
      case .fileReadTooLarge: number = EFBIG
      case .fileReadInvalidFileName, .fileWriteInvalidFileName: number = EINVAL
      case .fileReadCorruptFile, .coderReadCorrupt: return "Invalid data"
      case .userCancelled: number = EINTR
      default: number = EIO
      }
    }
  case NSURLErrorDomain:
    switch URLError.Code(rawValue: ns.code) {
    case .timedOut: number = ETIMEDOUT
    case .cannotConnectToHost: number = ECONNREFUSED
    case .networkConnectionLost: number = ECONNRESET
    case .notConnectedToInternet: number = ENETUNREACH
    case .cannotFindHost, .dnsLookupFailed: return "Unknown host"
    case .badURL, .unsupportedURL: return "Invalid URL"
    case .cancelled: number = EINTR
    case .secureConnectionFailed: return "TLS connection failed"
    case .serverCertificateUntrusted, .serverCertificateHasBadDate,
      .serverCertificateHasUnknownRoot,
      .serverCertificateNotYetValid:
      return "TLS certificate verification failed"
    default: return "Network request failed"
    }
  default: number = EIO
  }
  return String(cString: strerror(number))
}

func shellRegex(pattern: String, options: NSRegularExpression.Options = []) throws
  -> NSRegularExpression
{
  do { return try NSRegularExpression(pattern: pattern, options: options) } catch {
    throw ShellFailure("Invalid regular expression")
  }
}
