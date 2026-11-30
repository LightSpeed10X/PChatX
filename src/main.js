const SESSION_KEY = "pchatx.matrix.session";
const EMOJIS = ["😀", "😂", "🥰", "😊", "😍", "🤔", "😅", "🙌", "👏", "✨", "❤️", "💜", "🔥", "🌿", "☀️", "🎉", "👍", "🥹"];
const ALLOWED_IMAGE_TYPES = new Set(["image/avif", "image/gif", "image/jpeg", "image/png", "image/webp"]);

const $ = (selector, root = document) => root.querySelector(selector);
let client = null;
let session = null;
let activeRoomId = null;
let activeFilter = "all";
let toastTimeout;
let mediaGeneration = 0;
let matrixSdkPromise;
let attachmentCryptoPromise;
let releaseCryptoLock;
let cryptoLockName;
let accountAvatarMxc = null;
let accountAvatarObjectUrl = null;
let accountAvatarGeneration = 0;
const mediaObjectUrls = new Set();
const verificationChecks = new Map();
const historyLoading = new Set();
const historyExhausted = new Set();

function loadMatrixSdk() {
  matrixSdkPromise ||= import("matrix-js-sdk");
  return matrixSdkPromise;
}

function loadAttachmentCrypto() {
  attachmentCryptoPromise ||= import("matrix-encrypt-attachment");
  return attachmentCryptoPromise;
}

function acquireCryptoStoreLock(sessionInfo) {
  if (!navigator.locks?.request) {
    throw new Error("This browser does not support safe Matrix crypto storage. Use a current browser with Web Locks support.");
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const lockName = `pchatx-matrix-crypto:${sessionInfo.baseUrl}:${sessionInfo.userId}`;
    if (releaseCryptoLock && cryptoLockName === lockName) {
      resolve(true);
      return;
    }
    navigator.locks.request(lockName, { ifAvailable: true }, async (lock) => {
      if (!lock) {
        settled = true;
        resolve(false);
        return;
      }
      settled = true;
      cryptoLockName = lockName;
      resolve(true);
      await new Promise((release) => { releaseCryptoLock = release; });
    }).catch((error) => {
      if (!settled) reject(error);
      else showToast(`Matrix crypto storage lock failed: ${error.message}`);
    });
  });
}

function unlockCryptoStore() {
  if (!releaseCryptoLock) return;
  releaseCryptoLock();
  releaseCryptoLock = null;
  cryptoLockName = null;
}

function resetAccountScopedState() {
  activeRoomId = null;
  activeFilter = "all";
  verificationChecks.clear();
  historyLoading.clear();
  historyExhausted.clear();
  mediaGeneration += 1;
  for (const url of mediaObjectUrls) URL.revokeObjectURL(url);
  mediaObjectUrls.clear();
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("is-visible");
  clearTimeout(toastTimeout);
  toastTimeout = setTimeout(() => toast.classList.remove("is-visible"), 3200);
}

function initialsFor(value = "") {
  return value.replace(/^@/, "").split(/[\s:_-]+/).filter(Boolean).slice(0, 2).map((part) => part[0].toUpperCase()).join("") || "?";
}

function roomIsEncrypted(room) {
  return Boolean(room && room.hasEncryptionStateEvent());
}

function joinedRooms() {
  if (!client) return [];
  return client.getRooms().filter((room) => room.getMyMembership() === "join");
}

function latestMessage(room) {
  const events = room.getLiveTimeline().getEvents();
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.getType() === "m.room.message" || event.getType() === "m.room.encrypted") return event;
  }
  return null;
}

function messagePreview(room) {
  const event = latestMessage(room);
  if (!event) return roomIsEncrypted(room) ? "Encrypted conversation" : "Encryption is not enabled";
  if (event.getType() === "m.room.encrypted" && !event.getContent()?.msgtype) return "Encrypted message";
  const content = event.getContent() || {};
  if (content.msgtype === "m.image") return "Photo";
  if (content.msgtype === "m.file") return "File";
  return content.body || "Message";
}

function renderAvatar(element, name, url = "") {
  element.className = "avatar avatar-me";
  element.textContent = url ? "" : initialsFor(name);
  element.style.backgroundImage = url ? `url("${url}")` : "";
}

function renderConversations(query = $("#chat-search").value) {
  const list = $("#conversation-list");
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const rooms = joinedRooms().sort((a, b) => {
    const aEvent = latestMessage(a);
    const bEvent = latestMessage(b);
    return (bEvent?.getTs() || 0) - (aEvent?.getTs() || 0);
  });
  const unreadTotal = rooms.reduce((total, room) => total + (room.getUnreadNotificationCount("total") || 0), 0);
  $("#unread-count").textContent = String(unreadTotal);
  $("#all-count").textContent = String(rooms.length);

  const visible = rooms.filter((room) => {
    const matchesText = `${room.name || ""} ${messagePreview(room)}`.toLocaleLowerCase().includes(normalizedQuery);
    const unread = room.getUnreadNotificationCount("total") || 0;
    return matchesText && (activeFilter === "all" || unread > 0);
  });

  list.replaceChildren();
  if (!visible.length) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = rooms.length ? "No chats match your search." : "No conversations yet. Start an encrypted chat.";
    list.append(empty);
    return;
  }

  visible.forEach((room) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `conversation${room.roomId === activeRoomId ? " is-active" : ""}`;
    button.setAttribute("aria-label", `${room.name || "Conversation"}: ${messagePreview(room)}`);

    const avatar = document.createElement("span");
    renderAvatar(avatar, room.name || room.roomId);
    const info = document.createElement("span");
    info.className = "conversation-info";
    const top = document.createElement("span");
    top.className = "conversation-top";
    const name = document.createElement("strong");
    name.textContent = room.name || room.roomId;
    top.append(name);
    if (roomIsEncrypted(room)) {
      const lock = document.createElement("span");
      lock.className = "room-lock";
      lock.textContent = "🔒";
      lock.setAttribute("aria-label", "End-to-end encrypted");
      top.append(lock);
    }
    const peer = room.getMembers().find((member) =>
      member.membership === "join" && member.userId !== client.getUserId(),
    );
    if (peer && room.getMembers().filter((member) => member.membership === "join").length === 2) {
      const badge = document.createElement("span");
      badge.className = "verified-badge";
      badge.hidden = true;
      badge.setAttribute("aria-label", "Cross-signing verified");
      badge.title = "Cross-signing verified";
      badge.textContent = "✓";
      top.append(badge);
      checkVerified(peer.userId).then((verified) => { badge.hidden = !verified; });
    }
    const time = document.createElement("time");
    const event = latestMessage(room);
    time.textContent = event ? new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(event.getDate()) : "";
    top.append(time);

    const bottom = document.createElement("span");
    bottom.className = "conversation-bottom";
    const preview = document.createElement("span");
    preview.className = "preview";
    preview.textContent = messagePreview(room);
    bottom.append(preview);
    const unread = room.getUnreadNotificationCount("total") || 0;
    if (unread) {
      const badge = document.createElement("span");
      badge.className = "unread-badge";
      badge.textContent = String(unread);
      bottom.append(badge);
    }
    info.append(top, bottom);
    button.append(avatar, info);
    button.addEventListener("click", () => selectRoom(room.roomId));
    list.append(button);
  });
}

function eventMessageText(event) {
  const content = event.getContent() || {};
  if (event.getType() === "m.room.encrypted" && !content.msgtype) return "Unable to decrypt this message. Verify this device or restore your Matrix keys.";
  if (content.msgtype === "m.image" || content.msgtype === "m.file") return content.body || "Attachment";
  return content.body || "";
}

function renderMessages() {
  mediaGeneration += 1;
  for (const url of mediaObjectUrls) URL.revokeObjectURL(url);
  mediaObjectUrls.clear();
  const room = client?.getRoom(activeRoomId);
  const area = $("#message-area");
  const input = $("#message-input");
  const send = $(".send-button");
  area.replaceChildren();

  if (!room) {
    $("#chat-name").textContent = "Select a chat";
    $("#chat-presence").textContent = "Messages are end-to-end encrypted in locked rooms.";
    input.disabled = true;
    send.disabled = true;
    $("#encryption-hint").textContent = "Choose an encrypted chat to send messages.";
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = "Choose a conversation or start a new encrypted chat.";
    area.append(empty);
    return;
  }

  const encrypted = roomIsEncrypted(room);
  $("#chat-name").textContent = room.name || room.roomId;
  $("#chat-presence").textContent = encrypted ? "End-to-end encrypted room" : "Encryption is off. Sending is disabled.";
  $("#chat-verified").hidden = true;
  showVerificationBadge(room);
  renderAvatar($("#chat-avatar"), room.name || room.roomId);
  input.disabled = !encrypted;
  send.disabled = !encrypted;
  $("#photo-button").disabled = !encrypted;
  $("#gif-button").disabled = !encrypted;
  $("#encryption-hint").textContent = encrypted ? "🔒 End-to-end encrypted" : "This room is not encrypted.";

  if (!encrypted) {
    const warning = document.createElement("p");
    warning.className = "encryption-warning";
    warning.textContent = "This room is not end-to-end encrypted. PChatX has disabled sending here.";
    area.append(warning);
  }

  const divider = document.createElement("div");
  divider.className = "date-divider";
  divider.textContent = "Conversation";
  area.append(divider);
  const events = room.getLiveTimeline().getEvents().filter((event) =>
    event.getType() === "m.room.message" || event.getType() === "m.room.encrypted",
  );
  events.forEach((event) => {
    const text = eventMessageText(event);
    const content = event.getContent() || {};
    if (!text && content.msgtype !== "m.image") return;
    const mine = event.getSender() === client.getUserId();
    const row = document.createElement("div");
    row.className = `message-row${mine ? " mine" : ""}`;
    if (!mine) {
      const avatar = document.createElement("span");
      renderAvatar(avatar, event.getSender());
      row.append(avatar);
    }
    const stack = document.createElement("div");
    stack.className = "message-stack";
    const meta = document.createElement("div");
    meta.className = "message-meta";
    const name = document.createElement("strong");
    name.textContent = mine ? "You" : event.getSender();
    const time = document.createElement("time");
    time.textContent = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(event.getDate());
    meta.append(name, time);
    const bubble = document.createElement("div");
    bubble.className = "message-bubble";
    if (content.msgtype === "m.image") {
      renderEncryptedImage(event, bubble, mediaGeneration);
    } else {
      bubble.textContent = text;
    }
    stack.append(meta, bubble);
    row.append(stack);
    area.append(row);
  });
  area.scrollTop = area.scrollHeight;
}

function selectRoom(roomId) {
  activeRoomId = roomId;
  renderConversations();
  renderMessages();
  if (window.matchMedia("(max-width: 620px)").matches) $("#messages-view").classList.add("chat-open");
  const room = client.getRoom(roomId);
  const event = latestMessage(room);
  if (event && event.getSender() !== client.getUserId()) {
    client.sendReadReceipt(event).catch((error) => showToast(`Could not mark as read: ${error.message}`));
  }
}

async function showVerificationBadge(room) {
  const badge = $("#chat-verified");
  const contact = room.getMembers().find((member) =>
    member.membership === "join" && member.userId !== client.getUserId(),
  );
  if (!contact) return;
  try {
    const verified = await checkVerified(contact.userId);
    if (!client || activeRoomId !== room.roomId) return;
    badge.hidden = !verified;
  } catch (error) {
    showToast(`Could not check Matrix verification status: ${error.message}`);
  }
}

function checkVerified(userId) {
  if (!verificationChecks.has(userId)) {
    verificationChecks.set(userId, client.getCrypto().getUserVerificationStatus(userId)
      .then((status) => status.isCrossSigningVerified())
      .catch((error) => {
        showToast(`Could not check Matrix verification status: ${error.message}`);
        return false;
      }));
  }
  return verificationChecks.get(userId);
}

async function renderEncryptedImage(event, bubble, generation) {
  const content = event.getContent() || {};
  const encryptedFile = content.file;
  if (!encryptedFile || typeof encryptedFile.url !== "string" || !encryptedFile.url.startsWith("mxc://")) {
    bubble.textContent = "This image is not encrypted or has no encrypted media key.";
    return;
  }
  const image = document.createElement("img");
  image.alt = content.body || "Encrypted image";
  image.loading = "lazy";
  image.style.opacity = "0.5";
  bubble.append(image);
  try {
    const downloadUrl = client.mxcUrlToHttp(encryptedFile.url, undefined, undefined, undefined, false, true, true);
    const response = await fetch(downloadUrl, {
      headers: { Authorization: `Bearer ${client.getAccessToken()}` },
    });
    if (!response.ok) throw new Error(`Media download failed (${response.status}).`);
    const size = Number(response.headers.get("content-length") || 0);
    if (size > 10 * 1024 * 1024) throw new Error("Image exceeds the 10 MB limit.");
    const ciphertext = await response.arrayBuffer();
    if (ciphertext.byteLength > 10 * 1024 * 1024) throw new Error("Image exceeds the 10 MB limit.");
    const mimeType = content.info?.mimetype || "";
    if (!ALLOWED_IMAGE_TYPES.has(mimeType)) throw new Error("This image format is not supported.");
    const { decryptAttachment } = await loadAttachmentCrypto();
    const plaintext = await decryptAttachment(ciphertext, encryptedFile);
    const objectUrl = URL.createObjectURL(new Blob([plaintext], { type: mimeType }));
    if (generation !== mediaGeneration) {
      URL.revokeObjectURL(objectUrl);
      return;
    }
    mediaObjectUrls.add(objectUrl);
    image.src = objectUrl;
    image.style.opacity = "";
  } catch (error) {
    image.remove();
    bubble.textContent = `Could not decrypt this image: ${error.message}`;
  }
}

function openDialog(content) {
  $("#dialog-content").replaceChildren(content);
  const dialog = $("#app-dialog");
  if (!dialog.open) dialog.showModal();
}

function closeDialog() {
  if ($("#app-dialog").open) $("#app-dialog").close();
}

function dialogBody(title, subtitle) {
  const body = document.createElement("div");
  body.className = "dialog-body";
  const heading = document.createElement("h2");
  heading.textContent = title;
  const description = document.createElement("p");
  description.textContent = subtitle;
  body.append(heading, description);
  return body;
}

function dialogForm(onSubmit, submitText = "Save") {
  const form = document.createElement("form");
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (form.reportValidity()) onSubmit(form);
  });
  const actions = document.createElement("div");
  actions.className = "dialog-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.className = "secondary-button";
  cancel.textContent = "Cancel";
  cancel.addEventListener("click", closeDialog);
  const submit = document.createElement("button");
  submit.type = "submit";
  submit.className = "primary-button";
  submit.textContent = submitText;
  actions.append(cancel, submit);
  form.append(actions);
  return form;
}

function addField(form, title, input) {
  const label = document.createElement("label");
  label.className = "form-field";
  const text = document.createElement("span");
  text.textContent = title;
  label.append(text, input);
  form.insertBefore(label, form.querySelector(".dialog-actions"));
}

async function openNewChatDialog() {
  const body = dialogBody("New encrypted chat", "Enter the other person's full Matrix ID, such as @alice:matrix.org.");
  const userInput = document.createElement("input");
  userInput.type = "text";
  userInput.placeholder = "@name:matrix.org";
  userInput.autocomplete = "off";
  userInput.required = true;
  const form = dialogForm(async () => {
    const userId = userInput.value.trim();
    if (!/^@[^:\s]+:[^:\s]+$/.test(userId)) {
      showToast("Enter a full Matrix ID, for example @alice:matrix.org.");
      return;
    }
    if (userId === client.getUserId()) {
      showToast("You cannot start a chat with yourself.");
      return;
    }
    const directRoomIds = client.getAccountData("m.direct")?.getContent()?.[userId] || [];
    const existing = directRoomIds.map((roomId) => client.getRoom(roomId))
      .find((room) => room && room.getMyMembership() === "join" && roomIsEncrypted(room));
    if (existing) {
      closeDialog();
      selectRoom(existing.roomId);
      return;
    }
    const button = form.querySelector(".primary-button");
    button.disabled = true;
    button.textContent = "Creating…";
    try {
      const response = await client.createRoom({
        is_direct: true,
        invite: [userId],
        preset: "trusted_private_chat",
        initial_state: [{
          type: "m.room.encryption",
          state_key: "",
          content: { algorithm: "m.megolm.v1.aes-sha2" },
        }],
      });
      const direct = client.getAccountData("m.direct")?.getContent() || {};
      direct[userId] = [...new Set([...(direct[userId] || []), response.room_id])];
      await client.setAccountData("m.direct", direct);
      closeDialog();
      await client.joinRoom(response.room_id);
      renderConversations();
      selectRoom(response.room_id);
    } catch (error) {
      button.disabled = false;
      button.textContent = "Start chat";
      showToast(`Could not create encrypted chat: ${error.message}`);
    }
  }, "Start chat");
  addField(form, "MATRIX ID", userInput);
  body.append(form);
  openDialog(body);
}

function openProfileDialog() {
  const userId = client.getUserId();
  const profile = client.getUser(userId);
  const body = dialogBody("Account", "Your Matrix identity and device security.");
  const identity = document.createElement("p");
  identity.className = "account-id";
  identity.textContent = userId;
  const encryption = document.createElement("p");
  encryption.className = "account-security-note";
  encryption.textContent = "PChatX uses Matrix end-to-end encryption for encrypted rooms. Keep a recovery key somewhere safe and verify devices before trusting them.";
  const matrixSettings = document.createElement("a");
  matrixSettings.href = "https://app.element.io/";
  matrixSettings.target = "_blank";
  matrixSettings.rel = "noopener noreferrer";
  matrixSettings.textContent = "Open Element to manage Matrix security and key recovery";
  const nameInput = document.createElement("input");
  nameInput.type = "text";
  nameInput.maxLength = 100;
  nameInput.value = profile?.displayName || "";
  nameInput.placeholder = userId;
  const avatarInput = document.createElement("input");
  avatarInput.type = "file";
  avatarInput.accept = "image/png,image/jpeg,image/webp,image/gif";
  const presenceSelect = document.createElement("select");
  [
    ["online", "Available"],
    ["unavailable", "Away"],
    ["offline", "Offline"],
  ].forEach(([value, label]) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    presenceSelect.append(option);
  });
  presenceSelect.value = profile?.presence || "online";
  const form = dialogForm(async () => {
    const save = form.querySelector(".primary-button");
    save.disabled = true;
    try {
      const displayName = nameInput.value.trim();
      if (displayName) await client.setDisplayName(displayName);
      await client.setPresence({ presence: presenceSelect.value });
      const avatarFile = avatarInput.files?.[0];
      if (avatarFile) {
        if (!ALLOWED_IMAGE_TYPES.has(avatarFile.type) || avatarFile.size > 5 * 1024 * 1024) {
          throw new Error("Choose a PNG, JPEG, WebP, or GIF avatar up to 5 MB.");
        }
        const upload = await client.uploadContent(avatarFile, { type: avatarFile.type, includeFilename: false });
        await client.setAvatarUrl(upload.content_uri);
      }
      closeDialog();
      updateAccount();
      showToast("Account profile updated.");
    } catch (error) {
      save.disabled = false;
      showToast(`Could not update account profile: ${error.message}`);
    }
  });
  addField(form, "DISPLAY NAME", nameInput);
  addField(form, "PRESENCE", presenceSelect);
  addField(form, "PROFILE PHOTO (UP TO 5 MB)", avatarInput);
  const signOut = document.createElement("button");
  signOut.type = "button";
  signOut.className = "sign-out-button";
  signOut.textContent = "Sign out";
  signOut.addEventListener("click", async () => {
    signOut.disabled = true;
    try {
      await client.logout();
      client.stopClient();
      unlockCryptoStore();
      resetAccountScopedState();
      accountAvatarGeneration += 1;
      if (accountAvatarObjectUrl) URL.revokeObjectURL(accountAvatarObjectUrl);
      accountAvatarObjectUrl = null;
      accountAvatarMxc = null;
      sessionStorage.removeItem(SESSION_KEY);
      client = null;
      session = null;
      activeRoomId = null;
      closeDialog();
      showLogin();
    } catch (error) {
      signOut.disabled = false;
      showToast(`Could not sign out: ${error.message}`);
    }
  });
  body.append(identity, encryption, matrixSettings, form, signOut);
  openDialog(body);
}

function updateAccount() {
  const userId = client?.getUserId() || "";
  const profile = client?.getUser(userId);
  const name = profile?.displayName || userId;
  const avatarMxc = profile?.avatarUrl || null;
  if (avatarMxc === accountAvatarMxc) {
    renderAvatar($("#inbox-account-avatar"), name, accountAvatarObjectUrl || "");
    renderAvatar($("#chat-account-avatar"), name, accountAvatarObjectUrl || "");
    return;
  }
  accountAvatarMxc = avatarMxc;
  accountAvatarGeneration += 1;
  const generation = accountAvatarGeneration;
  if (accountAvatarObjectUrl) URL.revokeObjectURL(accountAvatarObjectUrl);
  accountAvatarObjectUrl = null;
  renderAvatar($("#inbox-account-avatar"), name);
  renderAvatar($("#chat-account-avatar"), name);
  if (!avatarMxc || !avatarMxc.startsWith("mxc://")) return;

  const currentClient = client;
  const avatarUrl = currentClient.mxcUrlToHttp(avatarMxc, 64, 64, "crop", false, true, true);
  if (!avatarUrl) {
    showToast("Could not load the Matrix profile photo URL.");
    return;
  }
  fetch(avatarUrl, { headers: { Authorization: `Bearer ${currentClient.getAccessToken()}` } })
    .then(async (response) => {
      if (!response.ok) throw new Error(`Profile photo download failed (${response.status}).`);
      const size = Number(response.headers.get("content-length") || 0);
      if (size > 5 * 1024 * 1024) throw new Error("Profile photo exceeds the 5 MB limit.");
      const blob = await response.blob();
      if (blob.size > 5 * 1024 * 1024) throw new Error("Profile photo exceeds the 5 MB limit.");
      if (!ALLOWED_IMAGE_TYPES.has(blob.type)) throw new Error("Unsupported profile photo format.");
      if (generation !== accountAvatarGeneration || currentClient !== client) return;
      accountAvatarObjectUrl = URL.createObjectURL(blob);
      renderAvatar($("#inbox-account-avatar"), name, accountAvatarObjectUrl);
      renderAvatar($("#chat-account-avatar"), name, accountAvatarObjectUrl);
    })
    .catch((error) => {
      if (generation === accountAvatarGeneration) showToast(error.message);
    });
}

function setAuthenticatedView() {
  $("#login-screen").hidden = true;
  $(".app-shell").hidden = false;
  updateAccount();
  renderConversations();
  renderMessages();
}

function showLogin() {
  $(".app-shell").hidden = true;
  $("#login-screen").hidden = false;
  $("#login-password").value = "";
  $("#login-error").hidden = true;
}

async function connectSession(nextSession) {
  const sdkApi = await loadMatrixSdk();
  session = nextSession;
  if (!await acquireCryptoStoreLock(session)) {
    throw new Error("This Matrix account is already open in another PChatX tab. Sign out there first to protect its encryption keys.");
  }
  resetAccountScopedState();
  try {
    if (!window.indexedDB) throw new Error("IndexedDB is unavailable in this browser.");
    const cryptoDbName = `pchatx:crypto:${encodeURIComponent(session.baseUrl)}:${encodeURIComponent(session.userId)}`;
    sdkApi.setCryptoStoreFactory(() => new sdkApi.IndexedDBCryptoStore(window.indexedDB, cryptoDbName));
    const nextClient = sdkApi.createClient({
      baseUrl: session.baseUrl,
      accessToken: session.accessToken,
      userId: session.userId,
      deviceId: session.deviceId,
      refreshToken: session.refreshToken,
      timelineSupport: true,
    });
    await nextClient.initRustCrypto();
    client = nextClient;
    client.on(sdkApi.ClientEvent.Sync, (state) => {
      if (state === "PREPARED") {
        setAuthenticatedView();
      }
    });
    client.on(sdkApi.RoomEvent.Timeline, (event, room, toStartOfTimeline) => {
      if (toStartOfTimeline || !room) return;
      renderConversations();
      if (room.roomId === activeRoomId) renderMessages();
    });
    client.on(sdkApi.RoomEvent.Name, () => renderConversations());
    client.on(sdkApi.RoomEvent.MyMembership, () => renderConversations());
    client.on("userTrustStatusChanged", (userId) => {
      if (!client) return;
      verificationChecks.delete(userId);
      renderConversations();
      if (client.getRoom(activeRoomId)) renderMessages();
    });
    client.on(sdkApi.ClientEvent.Sync, (state, previousState, data) => {
      if (state === "ERROR" && previousState === "SYNCING") {
        showToast(data?.error?.message || "Connection interrupted. Reconnecting…");
      }
    });
    await client.startClient({ initialSyncLimit: 40 });
  } catch (error) {
    client?.stopClient();
    client = null;
    unlockCryptoStore();
    throw error;
  }
}

$("#login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = $("#login-submit");
  const errorElement = $("#login-error");
  let authClient = null;
  let authenticated = false;
  errorElement.hidden = true;
  button.disabled = true;
  button.textContent = "Connecting…";
  try {
    const sdkApi = await loadMatrixSdk();
    const homeserverUrl = new URL($("#homeserver").value.trim());
    if (homeserverUrl.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(homeserverUrl.hostname)) {
      throw new Error("Homeservers must use HTTPS so your password and session stay protected.");
    }
    if (homeserverUrl.username || homeserverUrl.password || homeserverUrl.search || homeserverUrl.hash) {
      throw new Error("Enter only a homeserver URL, without credentials, query, or fragment.");
    }
    const baseUrl = homeserverUrl.href.replace(/\/+$/, "");
    const userId = $("#login-email").value.trim();
    const password = $("#login-password").value;
    if (!/^@[^:\s]+:[^:\s]+$/.test(userId)) {
      throw new Error("Enter your full Matrix ID, for example @alice:matrix.org.");
    }
    if (!await acquireCryptoStoreLock({ baseUrl, userId })) {
      throw new Error("This Matrix account is already open in another PChatX tab. Sign out there first to protect its encryption keys.");
    }
    authClient = sdkApi.createClient({ baseUrl });
    const result = await authClient.login("m.login.password", {
      user: userId,
      password,
      initial_device_display_name: "PChatX Web",
    });
    authenticated = true;
    if (result.user_id !== userId) {
      unlockCryptoStore();
      if (!await acquireCryptoStoreLock({ baseUrl, userId: result.user_id })) {
        throw new Error("This Matrix account is already open in another PChatX tab. Sign out there first to protect its encryption keys.");
      }
    }
    const savedSession = {
      baseUrl,
      accessToken: result.access_token,
      refreshToken: result.refresh_token,
      userId: result.user_id,
      deviceId: result.device_id,
    };
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(savedSession));
    await connectSession(savedSession);
  } catch (error) {
    errorElement.textContent = error.message || "Could not sign in to this Matrix homeserver.";
    errorElement.hidden = false;
    if (authenticated && authClient) {
      try {
        await authClient.logout();
      } catch (logoutError) {
        showToast(`Could not revoke the incomplete Matrix session: ${logoutError.message}`);
      }
    }
    sessionStorage.removeItem(SESSION_KEY);
    if (client) client.stopClient();
    client = null;
    session = null;
    unlockCryptoStore();
    button.disabled = false;
    button.textContent = "Sign in";
  }
});

document.querySelectorAll(".inbox-tab").forEach((button) => button.addEventListener("click", () => {
  activeFilter = button.dataset.filter;
  document.querySelectorAll(".inbox-tab").forEach((tab) => {
    const active = tab === button;
    tab.classList.toggle("is-active", active);
    tab.setAttribute("aria-selected", String(active));
  });
  renderConversations();
}));

$("#chat-search").addEventListener("input", () => renderConversations());
$("#new-chat").addEventListener("click", () => openNewChatDialog());
$("#open-profile").addEventListener("click", openProfileDialog);
$("#open-profile-chat").addEventListener("click", openProfileDialog);
$("#back-to-chats").addEventListener("click", () => $("#messages-view").classList.remove("chat-open"));
$("#message-area").addEventListener("scroll", async (event) => {
  const area = event.currentTarget;
  const room = client?.getRoom(activeRoomId);
  if (!room || area.scrollTop > 40 || historyLoading.has(room.roomId) || historyExhausted.has(room.roomId)) return;
  historyLoading.add(room.roomId);
  const previousHeight = area.scrollHeight;
  const previousEventCount = room.getLiveTimeline().getEvents().length;
  try {
    await client.scrollback(room, 30);
    if (room.getLiveTimeline().getEvents().length <= previousEventCount) historyExhausted.add(room.roomId);
    if (room.roomId === activeRoomId) {
      renderMessages();
      area.scrollTop = area.scrollHeight - previousHeight;
    }
  } catch (error) {
    showToast(`Could not load older messages: ${error.message}`);
  } finally {
    historyLoading.delete(room.roomId);
  }
});

$("#message-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const room = client?.getRoom(activeRoomId);
  const input = $("#message-input");
  const text = input.value.trim();
  if (!text || !room || !roomIsEncrypted(room)) return;
  const send = $(".send-button");
  send.disabled = true;
  try {
    await client.sendTextMessage(room.roomId, text);
    input.value = "";
    input.style.height = "";
  } catch (error) {
    showToast(`Message could not be sent: ${error.message}`);
  } finally {
    send.disabled = false;
    input.focus();
  }
});

$("#message-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    $("#message-form").requestSubmit();
  }
});
$("#message-input").addEventListener("input", (event) => {
  event.target.style.height = "auto";
  event.target.style.height = `${Math.min(event.target.scrollHeight, 100)}px`;
});

$("#photo-button").addEventListener("click", () => $("#photo-input").click());
$("#gif-button").addEventListener("click", () => $("#gif-input").click());
async function sendEncryptedImage(input) {
  const file = input.files?.[0];
  if (!file) return;
  input.value = "";
  const room = client?.getRoom(activeRoomId);
  if (!room || !roomIsEncrypted(room)) {
    showToast("Choose an end-to-end encrypted room before attaching media.");
    return;
  }
  if (!ALLOWED_IMAGE_TYPES.has(file.type) || file.size > 10 * 1024 * 1024) {
    showToast("Choose a PNG, JPEG, WebP, AVIF, or GIF up to 10 MB.");
    return;
  }
  const photoButton = $("#photo-button");
  const gifButton = $("#gif-button");
  photoButton.disabled = true;
  gifButton.disabled = true;
  try {
    const { encryptAttachment } = await loadAttachmentCrypto();
    const encrypted = await encryptAttachment(await file.arrayBuffer());
    const upload = await client.uploadContent(
      new Blob([encrypted.data], { type: "application/octet-stream" }),
      { type: "application/octet-stream", includeFilename: false },
    );
    const content = {
      msgtype: "m.image",
      body: file.name,
      file: { ...encrypted.info, url: upload.content_uri },
      info: { mimetype: file.type || "application/octet-stream", size: file.size },
    };
    await client.sendEvent(room.roomId, "m.room.message", content);
  } catch (error) {
    showToast(`Encrypted upload failed: ${error.message}`);
  } finally {
    photoButton.disabled = false;
    gifButton.disabled = false;
  }
}

$("#photo-input").addEventListener("change", (event) => sendEncryptedImage(event.currentTarget));
$("#gif-input").addEventListener("change", (event) => sendEncryptedImage(event.currentTarget));

$("#emoji-picker").replaceChildren(...EMOJIS.map((emoji) => {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = emoji;
  button.setAttribute("aria-label", `Insert ${emoji}`);
  button.addEventListener("click", () => {
    const input = $("#message-input");
    input.setRangeText(emoji, input.selectionStart, input.selectionEnd, "end");
    input.focus();
    $("#emoji-picker").hidden = true;
  });
  return button;
}));
$("#emoji-button").addEventListener("click", () => { $("#emoji-picker").hidden = !$("#emoji-picker").hidden; });
document.addEventListener("click", (event) => {
  if (!event.target.closest(".emoji-wrap")) $("#emoji-picker").hidden = true;
});
$("#app-dialog").addEventListener("click", (event) => {
  if (event.target === $("#app-dialog")) closeDialog();
});
document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    $("#chat-search").focus();
  }
});

const existingSession = sessionStorage.getItem(SESSION_KEY);
if (existingSession) {
  try {
    connectSession(JSON.parse(existingSession)).catch((error) => {
      sessionStorage.removeItem(SESSION_KEY);
      showLogin();
      $("#login-error").textContent = error.message;
      $("#login-error").hidden = false;
    });
  } catch (error) {
    sessionStorage.removeItem(SESSION_KEY);
    showLogin();
    $("#login-error").textContent = `Saved session is invalid: ${error.message}`;
    $("#login-error").hidden = false;
  }
}
