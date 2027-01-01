import ActivityKit
import SwiftUI
import WidgetKit

@main
struct TripBundle: WidgetBundle {
    var body: some Widget { TripWidget() }
}

/// Le trajet suivi : carte de l'écran verrouillé, et bulle des iPhone qui en ont une.
struct TripWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: TripAttributes.self) { context in
            HStack(spacing: 12) {
                Badge(step: context.state)
                StepText(step: context.state, late: context.isStale)
                Spacer(minLength: 8)
                Countdown(at: context.state.at, late: context.isStale).font(.title2.bold())
            }
            .padding()
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) { Badge(step: context.state) }
                DynamicIslandExpandedRegion(.trailing) { Countdown(at: context.state.at, late: context.isStale).font(.title2.bold()) }
                DynamicIslandExpandedRegion(.bottom) { StepText(step: context.state, late: context.isStale) }
            } compactLeading: {
                Badge(step: context.state)
            } compactTrailing: {
                Countdown(at: context.state.at, late: context.isStale)
            } minimal: {
                Badge(step: context.state)
            }
        }
    }
}

private struct StepText: View {
    let step: TripAttributes.ContentState
    let late: Bool
    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(step.text.prefix(1).uppercased() + step.text.dropFirst()).font(.headline).lineLimit(2)
            if late {
                Text("Ouvrez l'application pour l'heure à jour.").font(.subheadline).foregroundStyle(.secondary)
            } else {
                Text("Prévu à \(step.at, style: .time)").font(.subheadline).foregroundStyle(.secondary)
            }
        }
    }
}

/// Compte à rebours dessiné par iOS, sans l'application. Il s'arrête à zéro.
private struct Countdown: View {
    let at: Date
    let late: Bool
    var body: some View {
        if late {
            Text("–").accessibilityLabel("Heure dépassée")
        } else {
            Text(timerInterval: min(Date.now, at)...at, countsDown: true)
                .monospacedDigit().multilineTextAlignment(.trailing).frame(maxWidth: 76, alignment: .trailing)
        }
    }
}

private struct Badge: View {
    let step: TripAttributes.ContentState
    var body: some View {
        if let ligne = step.ligne {
            Text(ligne).font(.headline).foregroundStyle(color(step.ink) ?? .white)
                .padding(.horizontal, 7).padding(.vertical, 1)
                .background(color(step.color) ?? .blue, in: RoundedRectangle(cornerRadius: 6))
                .accessibilityLabel("Ligne \(ligne)")
        } else if step.icon == "velo" {
            Image(systemName: "bicycle").accessibilityLabel("À vélo")
        } else {
            Image(systemName: "figure.walk").accessibilityLabel("À pied")
        }
    }

    private func color(_ hex: String?) -> Color? {
        guard let hex, let n = Int(hex.dropFirst(), radix: 16) else { return nil }
        return Color(red: Double(n >> 16 & 255) / 255, green: Double(n >> 8 & 255) / 255, blue: Double(n & 255) / 255)
    }
}
