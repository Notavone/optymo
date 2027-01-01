import { createSetting } from "./setting.ts";

/** Montrer aussi les bus garés dans un dépôt. */
export const { set: setShowParked, use: useShowParked } = createSetting("optymo-parked");
