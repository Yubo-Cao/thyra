/// Opaque sRGB colors in 0xRRGGBB notation. ANSI colors are in SGR order.
public struct TerminalTheme: Equatable, Sendable, Identifiable {
    public let id: String
    public let foreground: UInt32
    public let background: UInt32
    public let ansi: [UInt32]

    public let cursor: UInt32
    public let selection: UInt32
    public let selectionOpacity: Double

    private init(id: String, foreground: UInt32, background: UInt32, cursor: UInt32? = nil,
                 selectionOpacity: Double = 0.3, ansi: [UInt32]) {
        self.id = id
        self.foreground = foreground
        self.background = background
        self.cursor = cursor ?? foreground
        self.selection = cursor ?? foreground
        self.selectionOpacity = selectionOpacity
        self.ansi = ansi
    }

    public var isDark: Bool {
        let red = (background >> 16) & 255
        let green = (background >> 8) & 255
        let blue = background & 255
        return red * 299 + green * 587 + blue * 114 < 128_000
    }

    // web/src/terminalThemes.ts and terminalEngine.ts (dark uses DEFAULT_ANSI).
    public static let builtIn: [Self] = [
        Self(id: "dark", foreground: 0xd4d8df, background: 0x0e1014, cursor: 0x6ea0ff, ansi: [
            0x2e3436, 0xcc0000, 0x4e9a06, 0xc4a000, 0x3465a4, 0x75507b, 0x06989a, 0xd3d7cf,
            0x555753, 0xef2929, 0x8ae234, 0xfce94f, 0x729fcf, 0xad7fa8, 0x34e2e2, 0xeeeeec]),
        Self(id: "light", foreground: 0x24292f, background: 0xffffff, cursor: 0x2f6fe0, selectionOpacity: 0.2, ansi: [
            0x24292f, 0xcf222e, 0x116329, 0x7d4e00, 0x0969da, 0x8250df, 0x1b7c83, 0x6e7781,
            0x57606a, 0xa40e26, 0x1a7f37, 0x9a6700, 0x0550ae, 0x6639ba, 0x0a6b74, 0x8c959f]),
        Self(id: "solarized", foreground: 0x93a1a1, background: 0x002b36, ansi: [
            0x073642, 0xdc322f, 0x859900, 0xb58900, 0x268bd2, 0xd33682, 0x2aa198, 0xeee8d5,
            0x002b36, 0xcb4b16, 0x586e75, 0x657b83, 0x839496, 0x6c71c4, 0x93a1a1, 0xfdf6e3]),
        Self(id: "dracula", foreground: 0xf8f8f2, background: 0x282a36, ansi: [
            0x21222c, 0xff5555, 0x50fa7b, 0xf1fa8c, 0xbd93f9, 0xff79c6, 0x8be9fd, 0xf8f8f2,
            0x6272a4, 0xff6e6e, 0x69ff94, 0xffffa5, 0xd6acff, 0xff92df, 0xa4ffff, 0xffffff]),
        Self(id: "nord", foreground: 0xd8dee9, background: 0x2e3440, ansi: [
            0x3b4252, 0xbf616a, 0xa3be8c, 0xebcb8b, 0x81a1c1, 0xb48ead, 0x88c0d0, 0xe5e9f0,
            0x4c566a, 0xbf616a, 0xa3be8c, 0xebcb8b, 0x81a1c1, 0xb48ead, 0x8fbcbb, 0xeceff4]),
        Self(id: "gruvbox", foreground: 0xebdbb2, background: 0x282828, ansi: [
            0x282828, 0xcc241d, 0x98971a, 0xd79921, 0x458588, 0xb16286, 0x689d6a, 0xa89984,
            0x928374, 0xfb4934, 0xb8bb26, 0xfabd2f, 0x83a598, 0xd3869b, 0x8ec07c, 0xebdbb2]),
        Self(id: "tokyo-night", foreground: 0xc0caf5, background: 0x1a1b26, ansi: [
            0x15161e, 0xf7768e, 0x9ece6a, 0xe0af68, 0x7aa2f7, 0xbb9af7, 0x7dcfff, 0xa9b1d6,
            0x414868, 0xf7768e, 0x9ece6a, 0xe0af68, 0x7aa2f7, 0xbb9af7, 0x7dcfff, 0xc0caf5]),
        Self(id: "github-light", foreground: 0x24292f, background: 0xffffff, ansi: [
            0x24292f, 0xcf222e, 0x116329, 0x4d2d00, 0x0969da, 0x8250df, 0x1b7c83, 0x6e7781,
            0x57606a, 0xa40e26, 0x1a7f37, 0x633c01, 0x218bff, 0xa475f9, 0x3192aa, 0x8c959f]),
    ]

    public static func resolve(_ name: String, dark: Bool) -> Self {
        builtIn.first { $0.id == name.lowercased() } ?? builtIn[dark ? 0 : 1]
    }
}
