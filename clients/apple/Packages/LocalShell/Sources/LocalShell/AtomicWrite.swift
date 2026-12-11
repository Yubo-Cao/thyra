import Foundation

func atomicWrite(_ path: String, files: ShellFiles, body: (ShellOutput) async throws -> Void)
  async throws
{
  let tmp = join((path as NSString).deletingLastPathComponent, ".thyra-tmp-\(UUID().uuidString)")
  let handle = try files.file(tmp, .exclusive)
  defer { try? files.remove(tmp, directory: false) }
  if let info = try? files.info(path), info.regular {
    _ = fchmod(handle.fileDescriptor, info.raw.st_mode & 0o777)
  }
  try await body(.file(handle))
  try Task.checkCancellation()
  try handle.close()
  try files.rename(tmp, path)
}
