// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "ThyraKit",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [.library(name: "ThyraKit", targets: ["ThyraKit"])],
    dependencies: [.package(path: "../SessionKit")],
    targets: [
        .target(name: "ThyraKit", dependencies: ["SessionKit"]),
        .testTarget(name: "ThyraKitTests", dependencies: ["ThyraKit"], resources: [.copy("Fixtures")]),
    ]
)
