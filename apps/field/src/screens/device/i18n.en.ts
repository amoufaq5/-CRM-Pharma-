import type { Catalog } from "../../i18n/index.js";

export const en = {
  menu: "This device",
  menuDescription: "When it last synced, push notifications, the camera, and signing out.",
  title: "This device",

  // the "last synced" banner on every signed-in screen
  bannerNever: "Not synced yet on this device. Connect to the network to load products, prices and your stock.",
  bannerFresh: "Last synced {ago}",
  bannerWarn: "Last synced {ago}. Product, price and stock data may be out of date — connect to sync.",
  bannerBlocked:
    "Last synced {ago}. Product, price and stock data is too old to use: hand-outs are paused until this device syncs.",

  // sync section
  syncHeading: "Sync",
  lastSynced: "Last synced",
  never: "Never",
  syncAgo: "{when} ({ago})",
  policyRule: "Warns after {warn} without a sync, and pauses hand-outs after {block}.",
  policyDefault: "These are the default figures; your tenant has not changed them.",
  policySetAt: "Set by your tenant on {date}.",
  hours: { one: "{count} hour", other: "{count} hours" },
  syncNow: "Sync now",
  syncing: "Syncing…",
  syncOffline: "No network. Everything you record is kept on this phone and sent when it reconnects.",
  syncDone: "Synced.",
  syncFailed: "Could not reach the server, so nothing was refreshed. Try again when you have a signal.",

  // push
  pushHeading: "Notifications on this phone",
  pushWeb: "Push notifications are available in the phone app. In a browser, notifications are in the app's inbox.",
  pushRegistered: "This phone receives your notifications. A notification shows only a short title, never a patient or customer name.",
  pushRegistering: "Registering this phone for notifications…",
  pushDenied: "Notifications are turned off for this app in the phone's settings. Turn them on there to receive approvals and alerts.",
  pushUnavailable: "This phone could not register for notifications: {detail}",
  pushOffline: "This phone will register for notifications the next time it is online.",
  pushFailed: "The server did not accept this phone's registration: {detail}",
  pushRetry: "Try again",

  // my devices
  devicesHeading: "Phones signed in as you",
  devicesNone: "No phone is registered to receive your notifications.",
  devicesOffline: "No network, so this list could not be loaded.",
  devicesError: "The list could not be loaded: {detail}",
  deviceRow: "{platform} · ending <bdi>{suffix}</bdi>",
  deviceMeta: "Registered {registered} · last seen {seen}",
  thisDevice: "This phone",
  platformAndroid: "Android",
  platformIos: "iPhone",
  removeDevice: "Stop notifications",
  removed: "That phone no longer receives your notifications.",
  removeFailed: "Nothing was changed: {detail}",

  // camera
  cameraHeading: "Camera",
  cameraNote: "Receipts and signatures can be photographed and attached to a record.",
  cameraCheck: "Check the camera",
  cameraOk: "The camera works: the photo was {size} KB.",
  cameraCancelled: "No photo was taken.",
  cameraFailed: "The camera could not be used: {detail}",

  // sign out
  signOutHeading: "Sign out",
  signOutNote: "Signing out stops this phone receiving your notifications.",
  signOutPending: {
    one: "{count} record is still waiting to be sent. It stays on this phone and is sent when you sign in again.",
    other: "{count} records are still waiting to be sent. They stay on this phone and are sent when you sign in again.",
  },
  signOut: "Sign out",
  signedOut: "Signed out.",
  signedOutOffline: "Signed out. This phone was offline, so it may receive one more notification before the server hears.",

  // compliance: the policy form
  policyHeading: "Offline limits",
  policyFormNote:
    "How long a phone may go without a sync. Changing the warning takes your signature; changing the pause needs a second person to approve it.",
  warnHours: "Warn after (hours)",
  blockHours: "Pause hand-outs after (hours)",
  reason: "Your reason",
  reasonPlaceholder: "Why these figures, in a sentence",
  savePolicy: "Save",
  policySaved: "Saved. Every phone in your tenant is held to these figures from its next sync.",
  policyProposed: "Sent for approval. The pause changes once a second person approves it.",
  policyNoChange: "Those are already the figures — nothing to change.",
  policyNoNetwork: "No network, so nothing was changed. A policy must reach the server before it applies.",
  policyRefused: "Not saved: {detail}",
  policyInvalid: "The warning must come before the pause, and both must be whole hours from 1 to 720.",
  policyNeedsReason: "Say why, in at least ten characters: the change is recorded with your name.",

  // hand-out guard (used by the samples area)
  handOutStale: "Hand-outs are paused: this phone last synced {ago}, beyond your tenant's limit. Connect and sync, then try again.",
  handOutNeverSynced: "Hand-outs need this phone to have synced at least once.",
  handOutNotConfirmed: "This lot is not in your confirmed stock on this phone, so it cannot be handed out offline. Sync first.",
  handOutAbove: "That is more than your confirmed stock of this lot on this phone ({available}), after what is already waiting to be sent.",

  // a tapped push
  pushOpenHeading: "Notification",
  pushOpenMissing: "This notification is no longer in your inbox.",
  pushOpenOffline: "No network. Open the app again when you are online to read this notification.",
  pushOpenError: "The notification could not be loaded: {detail}",
  pushOpenReceived: "Received {when}",
} satisfies Catalog;
