import ActivityKit
import Capacitor

/// La bulle du trajet suivi, et sa carte sur l'écran verrouillé. Appelé par le site (src/lib/tracking.ts).
@objc(TripActivityPlugin)
class TripActivityPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "TripActivityPlugin"
    let jsName = "TripActivity"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "show", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "end", returnType: CAPPluginReturnPromise)
    ]

    /// Montre l'étape suivante. La bulle n'apparaît que si l'application est à l'écran ; elle change ensuite aussi en arrière-plan.
    @objc func show(_ call: CAPPluginCall) {
        guard let at = call.getDate("at"), let text = call.getString("text") else { return call.reject("at et text attendus") }
        let state = TripAttributes.ContentState(
            at: at, text: text, ligne: call.getString("ligne"), color: call.getString("color"), ink: call.getString("ink"),
            icon: call.getString("icon") ?? "bus"
        )
        // Sans nouvelle de l'application 5 min après l'étape, la bulle dit que son heure est dépassée.
        let content = ActivityContent(state: state, staleDate: at.addingTimeInterval(5 * 60))
        Task {
            if let activity = Activity<TripAttributes>.activities.first(where: { $0.activityState == .active || $0.activityState == .stale }) {
                await activity.update(content)
            } else {
                do {
                    _ = try Activity.request(attributes: TripAttributes(), content: content)
                } catch {
                    return call.reject(error.localizedDescription)
                }
            }
            call.resolve()
        }
    }

    /// Retire la bulle, même restée d'un trajet fini pendant que l'application était fermée.
    @objc func end(_ call: CAPPluginCall) {
        Task {
            for activity in Activity<TripAttributes>.activities {
                await activity.end(nil, dismissalPolicy: .immediate)
            }
            call.resolve()
        }
    }
}
