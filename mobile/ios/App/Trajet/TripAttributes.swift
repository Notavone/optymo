import ActivityKit
import Foundation

/// Ce que montrent la bulle et l'écran verrouillé, commun à l'application (TripActivity.swift) et à l'extension (TripWidget.swift).
struct TripAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        var at: Date // heure de l'étape
        var text: String // « descendre à Rome »
        var ligne: String? // numéro du bus
        var color: String? // fond et encre de sa pastille, « #rrggbb »
        var ink: String?
        var icon: String // « bus », « velo » ou « pied »
    }
}
