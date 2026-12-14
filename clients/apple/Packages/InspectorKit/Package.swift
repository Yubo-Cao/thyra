// swift-tools-version: 6.2
import PackageDescription

let grammars = ["Bash", "C", "CPP", "CSS", "Go", "HTML", "JavaScript", "JSON", "Markdown",
                "Python", "Rust", "Swift", "TOML", "TSX", "TypeScript", "YAML"]
let package = Package(
    name: "InspectorKit",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [.library(name: "InspectorKit", targets: ["InspectorKit"])],
    dependencies: [
        .package(url: "https://github.com/simonbs/Runestone", exact: "0.5.2"),
        .package(url: "https://github.com/simonbs/TreeSitterLanguages", exact: "0.1.10"),
    ],
    targets: [
        .target(name: "InspectorKit", dependencies: [
            .product(name: "Runestone", package: "Runestone", condition: .when(platforms: [.iOS]))
        ] + grammars.map {
            .product(name: "TreeSitter\($0)Runestone", package: "TreeSitterLanguages", condition: .when(platforms: [.iOS]))
        }),
        .testTarget(name: "InspectorKitTests", dependencies: ["InspectorKit"]),
    ]
)
