import Foundation

func atomicWrite(
  _ path: String, files: ShellFiles, mode: mode_t? = nil, body: (ShellOutput) async throws -> Void
)
  async throws
{
  let tmp = join((path as NSString).deletingLastPathComponent, ".thyra-tmp-\(UUID().uuidString)")
  let handle = try files.file(tmp, .exclusive)
  defer { try? files.remove(tmp, directory: false) }
  let permissions = mode ?? (try? files.info(path).raw.st_mode)
  if let permissions, fchmod(handle.fileDescriptor, permissions & 0o777) != 0 {
    throw ShellFailure("cannot set permissions on \(path)")
  }
  try await body(.file(handle))
  try Task.checkCancellation()
  try handle.close()
  try files.rename(tmp, path)
}
