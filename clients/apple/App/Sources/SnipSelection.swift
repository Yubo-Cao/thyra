import SwiftUI

struct SnipSelection: View {
    @Binding var rect: CGRect?
    @State private var drag: Drag?

    private enum Drag {
        case resize(anchor: CGPoint, offset: CGSize)
        case move(CGRect)
    }

    var body: some View {
        GeometryReader { geometry in
            let bounds = CGRect(origin: .zero, size: geometry.size)
            ZStack {
                Path { path in
                    path.addRect(bounds)
                    if let rect { path.addRect(rect) }
                }
                .fill(.black.opacity(0.38), style: FillStyle(eoFill: true))
                if let rect {
                    Rectangle().stroke(.white, lineWidth: 2)
                        .frame(width: rect.width, height: rect.height)
                        .position(x: rect.midX, y: rect.midY)
                    ForEach(0..<4) { index in
                        Circle().fill(.tint).stroke(.white, lineWidth: 2)
                            .frame(width: 16, height: 16)
                            .position(corners(rect)[index])
                    }
                } else {
                    Text("Drag to select an area")
                        .font(.subheadline.weight(.medium))
                        .padding(.horizontal, 16).padding(.vertical, 10)
                        .background(.regularMaterial, in: .capsule)
                }
            }
            .frame(width: bounds.width, height: bounds.height)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 1)
                .onChanged { value in
                    let mode = drag ?? start(at: value.startLocation)
                    drag = mode
                    switch mode {
                    case .resize(let anchor, let offset):
                        let x = min(max(value.location.x + offset.width, 0), bounds.width)
                        let y = min(max(value.location.y + offset.height, 0), bounds.height)
                        rect = CGRect(x: anchor.x, y: anchor.y, width: x - anchor.x, height: y - anchor.y).standardized
                    case .move(let initial):
                        rect = CGRect(x: min(max(0, initial.minX + value.translation.width), bounds.width - initial.width),
                                      y: min(max(0, initial.minY + value.translation.height), bounds.height - initial.height),
                                      width: initial.width, height: initial.height)
                    }
                }
                .onEnded { _ in
                    drag = nil
                    if let area = rect, area.width < 4 || area.height < 4 { rect = nil }
                })
            .onChange(of: geometry.size) { drag = nil; rect = nil }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Snip selection")
            .accessibilityIdentifier("snip.selection")
        }
    }

    private func corners(_ rect: CGRect) -> [CGPoint] {
        [CGPoint(x: rect.minX, y: rect.minY), CGPoint(x: rect.maxX, y: rect.minY),
         CGPoint(x: rect.minX, y: rect.maxY), CGPoint(x: rect.maxX, y: rect.maxY)]
    }

    private func start(at point: CGPoint) -> Drag {
        if let rect {
            let points = corners(rect)
            func distance(_ i: Int) -> CGFloat { hypot(points[i].x - point.x, points[i].y - point.y) }
            if let i = points.indices.min(by: { distance($0) < distance($1) }), distance(i) <= 25 {
                return .resize(anchor: points[3 - i], offset: CGSize(width: points[i].x - point.x, height: points[i].y - point.y))
            }
            if rect.contains(point) { return .move(rect) }
        }
        return .resize(anchor: point, offset: .zero)
    }
}
