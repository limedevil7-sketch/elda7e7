const crypto = require('node:crypto');
const admin = require('firebase-admin');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');

admin.initializeApp();
const db = admin.firestore();
const SUPABASE_URL = defineSecret('SUPABASE_URL');
const SUPABASE_SERVICE_ROLE_KEY = defineSecret('SUPABASE_SERVICE_ROLE_KEY');
const SCHOOLS = new Set(['cairo', 'ain-shams', 'helwan', 'menoufia']);
const MODERATOR_SCHOOLS = Object.freeze({ mod1: 'cairo', mod2: 'ain-shams', mod3: 'helwan', mod4: 'menoufia' });
const USERNAME_RE = /^[a-z0-9._-]{3,32}$/;

function normalizeUsername(value) {
  return String(value || '').trim().toLowerCase();
}

function accountEmail(username) {
  const digest = crypto.createHash('sha256').update(normalizeUsername(username)).digest('hex');
  return `${digest}@accounts.elda7e7.example`;
}

function validateSchool(school) {
  if (!SCHOOLS.has(school)) throw new HttpsError('invalid-argument', 'اختر جامعة صحيحة.');
}

function validateModeratorSchool(username, school) {
  const expected = MODERATOR_SCHOOLS[normalizeUsername(username)];
  if (!expected) throw new HttpsError('invalid-argument', 'أسماء المشرفين المعتمدة هي mod1 وmod2 وmod3 وmod4 فقط.');
  if (school !== expected) throw new HttpsError('invalid-argument', 'هذا الحساب مخصص لجامعة أخرى ولا يمكن نقله.');
  return expected;
}

async function requireOwner(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'سجّل الدخول بصلاحية المالك.');
  const ref = db.collection('admins').doc(request.auth.uid);
  const snap = await ref.get();
  const profile = snap.exists ? snap.data() : null;
  if (!profile || profile.role !== 'owner' || profile.active !== true
      || request.auth.token.siteRole !== 'owner'
      || request.auth.token.siteVersion !== profile.sessionVersion) {
    throw new HttpsError('permission-denied', 'هذه العملية مخصصة للمالك.');
  }
  return { ref, profile };
}

async function logAdminAction(owner, action, target, university = '', details = {}) {
  try {
    await db.collection('activityLogs').add({
      uid: owner.uid,
      visitorKey: owner.uid,
      page: 'admin',
      actor: `مسؤول: ${String(owner.profile.username || 'المالك').slice(0, 80)}`,
      device: 'خادم الإدارة',
      browser: 'Firebase Functions',
      region: 'غير محدد',
      university: SCHOOLS.has(university) ? university : '',
      visibility: 'owner',
      action,
      target: String(target || '').slice(0, 160),
      details,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });
  } catch (error) {
    console.error('Admin audit log write failed', action, error);
  }
}

function supabaseAdminCall(method, path, body) {
  const base = SUPABASE_URL.value().replace(/\/$/, '');
  const key = SUPABASE_SERVICE_ROLE_KEY.value();
  return fetch(`${base}/auth/v1/admin${path}`, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json'
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  }).then(async response => {
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (_) {}
    if (!response.ok) {
      console.error('Supabase Auth admin request failed', method, path, response.status);
      throw new HttpsError('failed-precondition', 'تعذر تجهيز حساب التخزين. راجع إعداد Supabase.');
    }
    return data;
  });
}

async function findSupabaseUser(email) {
  const result = await supabaseAdminCall('GET', '/users?page=1&per_page=1000');
  const users = Array.isArray(result) ? result : (result.users || []);
  return users.find(user => String(user.email || '').toLowerCase() === email.toLowerCase()) || null;
}

async function ensureSupabaseModerator({ profile, password, createOnly = false }) {
  const email = accountEmail(profile.username);
  const appMetadata = { site_role: 'moderator', university: profile.university, active: profile.active === true };
  if (profile.supabaseUid) {
    const updated = await supabaseAdminCall('PUT', `/users/${encodeURIComponent(profile.supabaseUid)}`, {
      password,
      app_metadata: appMetadata,
      ban_duration: profile.active ? 'none' : '876000h'
    });
    return updated.user || updated;
  }
  const existing = createOnly ? null : await findSupabaseUser(email);
  if (existing) {
    const updated = await supabaseAdminCall('PUT', `/users/${encodeURIComponent(existing.id)}`, {
      password,
      app_metadata: appMetadata,
      ban_duration: profile.active ? 'none' : '876000h'
    });
    return updated.user || updated;
  }
  const created = await supabaseAdminCall('POST', '/users', {
    email,
    password,
    email_confirm: true,
    app_metadata: appMetadata
  });
  return created.user || created;
}

async function reserveSchool(school, uid) {
  const slotRef = db.collection('universityAdminSlots').doc(school);
  await db.runTransaction(async tx => {
    const slot = await tx.get(slotRef);
    if (slot.exists && slot.data().uid && slot.data().uid !== uid) {
      if (slot.data().status === 'provisioning') {
        throw new HttpsError('already-exists', 'يجري تجهيز حساب آخر لهذه الجامعة. حاول مجددًا.');
      }
      const oldProfile = await tx.get(db.collection('admins').doc(slot.data().uid));
      if (oldProfile.exists && oldProfile.data().active === true) {
        throw new HttpsError('already-exists', 'يوجد حساب مشرف نشط لهذه الجامعة بالفعل.');
      }
    }
    tx.set(slotRef, { uid, university: school, status: 'provisioning', updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  });
  return slotRef;
}

async function releaseSchoolReservation(slotRef, uid) {
  await db.runTransaction(async tx => {
    const slot = await tx.get(slotRef);
    if (slot.exists && slot.data().uid === uid && slot.data().status === 'provisioning') tx.delete(slotRef);
  });
}

exports.createModerator = onCall({ secrets: [SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY], maxInstances: 4 }, async request => {
  const owner = await requireOwner(request);
  const username = normalizeUsername(request.data?.username);
  const password = String(request.data?.password || '');
  const university = String(request.data?.university || '');
  validateSchool(university);
  if (!USERNAME_RE.test(username)) throw new HttpsError('invalid-argument', 'اسم المستخدم غير صالح.');
  validateModeratorSchool(username, university);
  if (password.length < 10 || password.length > 128) throw new HttpsError('invalid-argument', 'كلمة المرور يجب أن تكون من 10 إلى 128 حرفًا.');

  const uid = crypto.randomUUID();
  const email = accountEmail(username);
  const slotRef = await reserveSchool(university, uid);
  let authCreated = false;
  let supabaseUid = '';
  try {
    const userRecord = await admin.auth().createUser({ uid, email, password, displayName: username, emailVerified: true });
    authCreated = true;
    const sessionVersion = crypto.randomUUID();
    const profile = { username, role: 'moderator', active: true, university, sessionVersion, createdAt: admin.firestore.FieldValue.serverTimestamp() };
    await admin.auth().setCustomUserClaims(userRecord.uid, { siteRole: 'moderator', siteVersion: sessionVersion });
    const supabaseUser = await ensureSupabaseModerator({ profile, password, createOnly: true });
    supabaseUid = supabaseUser.id;
    await db.collection('admins').doc(userRecord.uid).create({ ...profile, supabaseUid });
    await db.runTransaction(async tx => {
      const current = await tx.get(slotRef);
      if (!current.exists || current.data().uid !== userRecord.uid) throw new HttpsError('aborted', 'تعذر تثبيت خانة الجامعة. حاول مجددًا.');
      tx.set(slotRef, { uid: userRecord.uid, university, status: 'active', updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    });
    await logAdminAction({ uid: request.auth.uid, profile: owner.profile }, 'admin_account_create', username, university, { username, university });
    return { uid: userRecord.uid, username, university };
  } catch (error) {
    if (authCreated) await admin.auth().deleteUser(uid).catch(() => {});
    if (supabaseUid) await supabaseAdminCall('DELETE', `/users/${encodeURIComponent(supabaseUid)}`).catch(() => {});
    await db.collection('admins').doc(uid).delete().catch(() => {});
    await releaseSchoolReservation(slotRef, uid).catch(() => {});
    if (error instanceof HttpsError) throw error;
    throw new HttpsError('failed-precondition', 'تعذر إنشاء حساب المشرف. راجع اتصال Firebase وSupabase.');
  }
});

exports.assignModeratorUniversity = onCall({ secrets: [SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY], maxInstances: 4 }, async request => {
  const owner = await requireOwner(request);
  const uid = String(request.data?.uid || '');
  const university = String(request.data?.university || '');
  validateSchool(university);
  const ref = db.collection('admins').doc(uid);
  const snap = await ref.get();
  if (!snap.exists || snap.data().role !== 'moderator') throw new HttpsError('not-found', 'حساب المشرف غير موجود.');
  const profile = snap.data();
  validateModeratorSchool(profile.username, university);
  const sessionVersion = crypto.randomUUID();
  const isActive = await db.runTransaction(async tx => {
    const current = await tx.get(ref);
    if (!current.exists || current.data().role !== 'moderator') throw new HttpsError('not-found', 'حساب المشرف غير موجود.');
    const currentProfile = current.data();
    const active = currentProfile.active === true;
    const targetSlotRef = db.collection('universityAdminSlots').doc(university);
    const oldUniversity = currentProfile.university;
    const oldSlotRef = SCHOOLS.has(oldUniversity) && oldUniversity !== university
      ? db.collection('universityAdminSlots').doc(oldUniversity) : null;
    const targetSlot = await tx.get(targetSlotRef);
    const oldSlot = oldSlotRef ? await tx.get(oldSlotRef) : null;
    let targetProfile = null;
    if (active && targetSlot.exists && targetSlot.data().uid && targetSlot.data().uid !== uid) {
      if (targetSlot.data().status === 'provisioning') throw new HttpsError('already-exists', 'يجري تجهيز حساب آخر لهذه الجامعة. حاول مجددًا.');
      targetProfile = await tx.get(db.collection('admins').doc(targetSlot.data().uid));
      if (targetProfile.exists && targetProfile.data().active === true) throw new HttpsError('already-exists', 'يوجد حساب مشرف نشط لهذه الجامعة بالفعل.');
    }
    if (oldSlot?.exists && oldSlot.data().uid === uid) tx.delete(oldSlotRef);
    tx.update(ref, { university, sessionVersion });
    if (active) tx.set(targetSlotRef, { uid, university, status: 'active', updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    return active;
  });
  await admin.auth().setCustomUserClaims(uid, { siteRole: 'moderator', siteVersion: sessionVersion });
  if (profile.supabaseUid) {
    await supabaseAdminCall('PUT', `/users/${encodeURIComponent(profile.supabaseUid)}`, {
      app_metadata: { site_role: 'moderator', university, active: isActive }
    });
  }
  await logAdminAction({ uid: request.auth.uid, profile: owner.profile }, 'admin_account_assign', profile.username, university, { username: profile.username, university });
  return { uid, university };
});

exports.setModeratorStatus = onCall({ secrets: [SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY], maxInstances: 4 }, async request => {
  const owner = await requireOwner(request);
  const uid = String(request.data?.uid || '');
  const active = request.data?.active === true;
  const ref = db.collection('admins').doc(uid);
  const snap = await ref.get();
  if (!snap.exists || snap.data().role !== 'moderator') throw new HttpsError('not-found', 'حساب المشرف غير موجود.');
  const profile = snap.data();
  const presenceRef = db.collection('sitePresence').doc(uid);
  const university = await db.runTransaction(async tx => {
    const current = await tx.get(ref);
    if (!current.exists || current.data().role !== 'moderator') throw new HttpsError('not-found', 'حساب المشرف غير موجود.');
    const currentUniversity = current.data().university;
    if (active) validateModeratorSchool(current.data().username, currentUniversity);
    if (active && !SCHOOLS.has(currentUniversity)) throw new HttpsError('failed-precondition', 'عيّن الجامعة للحساب قبل العفو عنه.');
    const slotRef = SCHOOLS.has(currentUniversity) ? db.collection('universityAdminSlots').doc(currentUniversity) : null;
    const slot = slotRef ? await tx.get(slotRef) : null;
    let other = null;
    if (active && slot?.exists && slot.data().uid && slot.data().uid !== uid) {
      if (slot.data().status === 'provisioning') throw new HttpsError('already-exists', 'يجري تجهيز حساب آخر لهذه الجامعة. حاول مجددًا.');
      other = await tx.get(db.collection('admins').doc(slot.data().uid));
    }
    const presence = await tx.get(presenceRef);
    if (active && slotRef) {
      if (slot.exists && slot.data().uid && slot.data().uid !== uid) {
        if (other?.exists && other.data().active === true) throw new HttpsError('already-exists', 'يوجد حساب نشط آخر لهذه الجامعة.');
      }
      tx.set(slotRef, { uid, university: currentUniversity, status: 'active', updatedAt: admin.firestore.FieldValue.serverTimestamp() });
    } else if (!active && slotRef) {
      if (slot.exists && slot.data().uid === uid) tx.delete(slotRef);
    }
    tx.update(ref, { active });
    if (presence.exists) tx.update(presenceRef, { kicked: !active });
    return currentUniversity;
  });
  await admin.auth().updateUser(uid, { disabled: !active });
  if (profile.supabaseUid) {
    await supabaseAdminCall('PUT', `/users/${encodeURIComponent(profile.supabaseUid)}`, {
      app_metadata: { site_role: 'moderator', university, active },
      ban_duration: active ? 'none' : '876000h'
    });
  }
  await logAdminAction({ uid: request.auth.uid, profile: owner.profile }, active ? 'admin_pardon' : 'admin_kick', profile.username, university, { username: profile.username, university: university || '' });
  return { uid, active };
});

exports.resetModeratorPassword = onCall({ secrets: [SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY], maxInstances: 4 }, async request => {
  const owner = await requireOwner(request);
  const uid = String(request.data?.uid || '');
  const password = String(request.data?.password || '');
  if (password.length < 10 || password.length > 128) throw new HttpsError('invalid-argument', 'كلمة المرور يجب أن تكون من 10 إلى 128 حرفًا.');
  const ref = db.collection('admins').doc(uid);
  const snap = await ref.get();
  if (!snap.exists || snap.data().role !== 'moderator') throw new HttpsError('not-found', 'حساب المشرف غير موجود.');
  await admin.auth().updateUser(uid, { password, disabled: snap.data().active !== true });
  const profile = snap.data();
  const supabaseUser = await ensureSupabaseModerator({ profile, password });
  if (supabaseUser?.id && supabaseUser.id !== profile.supabaseUid) await ref.update({ supabaseUid: supabaseUser.id });
  await logAdminAction({ uid: request.auth.uid, profile: owner.profile }, 'admin_password_reset', profile.username, profile.university, { username: profile.username, university: profile.university || '' });
  return { uid };
});
