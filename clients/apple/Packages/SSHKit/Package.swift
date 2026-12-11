// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "SSHKit",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [.library(name: "SSHKit", targets: ["SSHKit"])],
    dependencies: [
        .package(path: "../SessionKit"),
        .package(url: "https://github.com/orlandos-nl/Citadel.git", from: "0.9.0"),
    ],
    targets: [
        .target(name: "SSHKit", dependencies: ["SessionKit", .product(name: "Citadel", package: "Citadel")]),
        .testTarget(name: "SSHKitTests", dependencies: ["SSHKit"]),
    ]
)
