// swift-tools-version: 6.2
import PackageDescription

// Compile the app's platform-neutral diagnostics sources directly through the links in Tests.
let package = Package(
    name: "ThyraDiagnostics",
    platforms: [.macOS(.v26)],
    dependencies: [.package(path: "../../Packages/SessionKit")],
    targets: [.testTarget(name: "DiagnosticsTests", dependencies: ["SessionKit"], path: "Tests")]
)
