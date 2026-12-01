import { auth } from '../firebase.js';
import {
  GoogleAuthProvider,
  FacebookAuthProvider,
  OAuthProvider,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  linkWithCredential,
  signOut,
  onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
const googleProvider = new GoogleAuthProvider();
const facebookProvider = new FacebookAuthProvider();
facebookProvider.addScope('email');

const USERS_STORAGE_KEY = 'cozy_journal_users_v1';
const SESSION_STORAGE_KEY = 'cozy_journal_session_v1';
const REDIRECT_PROVIDER_KEY = 'cozy_journal_oauth_redirect_provider_v1';
const PENDING_FACEBOOK_CREDENTIAL_KEY = 'cozy_journal_pending_facebook_credential_v1';
const PENDING_FACEBOOK_EMAIL_KEY = 'cozy_journal_pending_facebook_email_v1';

let authMode = 'login';
let pendingFacebookCredential = null;
let pendingFacebookEmail = '';

// Auth DOM Elements
const authHeadingEl = document.getElementById('authHeading');
const authSubEl = document.getElementById('authSub');
const authFormEl = document.getElementById('authForm');
const nameGroupEl = document.getElementById('nameGroup');
const authNameInput = document.getElementById('authName');
const authEmailInput = document.getElementById('authEmail');
const authPasswordInput = document.getElementById('authPassword');
const togglePasswordBtn = document.getElementById('togglePasswordBtn');
const eyeOpenIcon = document.getElementById('eyeOpenIcon');
const eyeOffIcon = document.getElementById('eyeOffIcon');
const googleLoginBtn = document.getElementById('googleLoginBtn');
const facebookLoginBtn = document.getElementById('facebookLoginBtn');
const authErrorEl = document.getElementById('authError');
const inAppBrowserNoticeEl = document.getElementById('inAppBrowserNotice');
const authSubmitBtn = document.getElementById('authSubmitBtn');
const switchAuthModeBtn = document.getElementById('switchAuthModeBtn');

function isInAppBrowser() {
  return /FBAN|FBAV|FB_IAB|FB4A|FBIOS|Instagram|Messenger|Zalo|TikTok|BytedanceWebview|musical_ly/i
    .test(navigator.userAgent || '');
}

function showOAuthError(message, err) {
  const code = err?.code || 'không có mã lỗi';
  const details = err?.message || String(err || 'Không có thông tin chi tiết.');
  authErrorEl.textContent = `${message}\nMã lỗi: ${code}\nChi tiết: ${details}`;
}

function isPopupFallbackError(err) {
  const popupErrors = [
    'auth/popup-blocked',
    'auth/popup-unsupported',
    'auth/operation-not-supported-in-this-environment'
  ];
  const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
  return popupErrors.includes(err?.code) ||
    (isMobile && err?.code === 'auth/web-storage-unsupported');
}

function getUsers() {
  try {
    const raw = localStorage.getItem(USERS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveUsers(users) {
  localStorage.setItem(USERS_STORAGE_KEY, JSON.stringify(users));
}

function extractPhotoURL(fbUser) {
  if (!fbUser) return '';
  if (fbUser.photoURL) return fbUser.photoURL;
  const providerPhoto = fbUser.providerData?.find(p => p?.photoURL)?.photoURL;
  return providerPhoto || '';
}

function upsertOAuthUser(profile) {
  const users = getUsers();
  let existing = users.find(
    u => u.id === profile.id || (profile.email && u.email === profile.email)
  );
  if (!existing) {
    existing = {
      ...profile,
      photoURL: profile.photoURL || '',
      createdAt: new Date().toISOString()
    };
    users.push(existing);
  } else {
    existing.name = profile.name || existing.name;
    existing.email = profile.email || existing.email;
    if (profile.photoURL) {
      existing.photoURL = profile.photoURL;
    }
  }
  saveUsers(users);
  return existing;
}

function hashPassword(password) {
  let hash = 2166136261;
  for (let i = 0; i < password.length; i++) {
    hash ^= password.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function resetPasswordVisibility() {
  authPasswordInput.type = 'password';
  eyeOpenIcon.style.display = 'block';
  eyeOffIcon.style.display = 'none';
  togglePasswordBtn.setAttribute('aria-label', 'Hiện mật khẩu');
}

function setAuthMode(mode) {
  authMode = mode;
  authErrorEl.textContent = '';
  resetPasswordVisibility();

  if (mode === 'register') {
    authHeadingEl.textContent = 'Tạo tài khoản';
    authSubEl.textContent = 'Tạo hồ sơ riêng để lưu giữ nhật ký của bạn trên trình duyệt.';
    nameGroupEl.style.display = 'flex';
    authPasswordInput.setAttribute('autocomplete', 'new-password');
    authSubmitBtn.textContent = 'Tạo tài khoản';
    switchAuthModeBtn.textContent = 'Đã có tài khoản? Đăng nhập';
  } else {
    authHeadingEl.textContent = 'Đăng nhập';
    authSubEl.textContent = 'Chào mừng trở lại. Nhập thông tin để mở nhật ký của bạn.';
    nameGroupEl.style.display = 'none';
    authPasswordInput.setAttribute('autocomplete', 'current-password');
    authSubmitBtn.textContent = 'Tiếp tục với Email';
    switchAuthModeBtn.textContent = 'Chưa có tài khoản? Tạo tài khoản mới';
  }
}

function enterMainWorkspace(user) {
  localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ userId: user.id }));
  window.location.href = '../index.html';
}

async function processOAuthResult(result, label) {
  let linkingFacebook = false;
  try {
    let u = result.user;

    if (label === 'Google' && pendingFacebookCredential) {
      const signedInEmail = (u.email || '').toLowerCase();
      if (pendingFacebookEmail && signedInEmail !== pendingFacebookEmail) {
        await signOut(auth);
        showOAuthError(`Hãy đăng nhập Google bằng email ${pendingFacebookEmail} để liên kết Facebook.`, {
          code: 'auth/email-mismatch',
          message: `Email Google phải trùng với ${pendingFacebookEmail}.`
        });
        return;
      }

      linkingFacebook = true;
      const linkedResult = await linkWithCredential(u, pendingFacebookCredential);
      u = linkedResult.user;
      pendingFacebookCredential = null;
      pendingFacebookEmail = '';
      linkingFacebook = false;
    }

    const profile = upsertOAuthUser({
      id: `oauth-${u.uid}`,
      name: u.displayName || u.email?.split('@')[0] || `Tài khoản ${label}`,
      email: u.email || `${u.uid}@${label.toLowerCase()}.local`,
      photoURL: extractPhotoURL(u),
      provider: label
    });
    authFormEl.reset();
    resetPasswordVisibility();
    enterMainWorkspace(profile);
  } catch (err) {
    if (err?.code === 'auth/account-exists-with-different-credential' && label === 'Facebook') {
      pendingFacebookCredential = FacebookAuthProvider.credentialFromError(err);
      pendingFacebookEmail = (err.customData?.email || '').toLowerCase();
      if (pendingFacebookCredential) {
        const accountEmail = pendingFacebookEmail ? ` (${pendingFacebookEmail})` : '';
        showOAuthError(
          `Tài khoản${accountEmail} đã được đăng ký bằng Google. ` +
          'Bấm "Tiếp tục với Google" bằng đúng email đó để đăng nhập và liên kết Facebook.',
          err
        );
        return;
      }
    }

    if (linkingFacebook) {
      pendingFacebookCredential = null;
      pendingFacebookEmail = '';
      const message = err?.code === 'auth/credential-already-in-use'
        ? 'Tài khoản Facebook này đã được liên kết với một tài khoản nhật ký khác.'
        : `Đã đăng nhập Google nhưng chưa liên kết được Facebook (${err?.code || 'lỗi Firebase'}).`;
      showOAuthError(message, err);
      return;
    }

    if (err?.code === 'auth/unauthorized-domain') {
      showOAuthError('Tên miền website chưa được thêm vào Firebase Authentication > Authorized domains.', err);
      return;
    }

    if (err?.code === 'auth/operation-not-allowed') {
      showOAuthError(`Đăng nhập ${label} chưa được bật trong Firebase Authentication > Sign-in method.`, err);
      return;
    }

    if (err?.code === 'auth/popup-closed-by-user') return;
    showOAuthError(`Đăng nhập ${label} thất bại.`, err);
  }
}

async function handleOAuthError(err, label) {
  if (err?.code === 'auth/popup-closed-by-user') return;

  if (err?.code === 'auth/account-exists-with-different-credential' && label === 'Facebook') {
    pendingFacebookCredential = FacebookAuthProvider.credentialFromError(err);
    pendingFacebookEmail = (err.customData?.email || '').toLowerCase();
    if (pendingFacebookCredential) {
      const accountEmail = pendingFacebookEmail ? ` (${pendingFacebookEmail})` : '';
      showOAuthError(
        `Tài khoản${accountEmail} đã được đăng ký bằng Google. ` +
        'Bấm "Tiếp tục với Google" bằng đúng email đó để đăng nhập và liên kết Facebook.',
        err
      );
      return;
    }
  }

  if (isPopupFallbackError(err)) {
    try {
      sessionStorage.setItem(REDIRECT_PROVIDER_KEY, label);
      if (pendingFacebookCredential) {
        sessionStorage.setItem(
          PENDING_FACEBOOK_CREDENTIAL_KEY,
          JSON.stringify(pendingFacebookCredential.toJSON())
        );
        sessionStorage.setItem(PENDING_FACEBOOK_EMAIL_KEY, pendingFacebookEmail);
      }
      await signInWithRedirect(auth, label === 'Google' ? googleProvider : facebookProvider);
      return;
    } catch (redirectError) {
      sessionStorage.removeItem(REDIRECT_PROVIDER_KEY);
      sessionStorage.removeItem(PENDING_FACEBOOK_CREDENTIAL_KEY);
      sessionStorage.removeItem(PENDING_FACEBOOK_EMAIL_KEY);
      showOAuthError(`Không thể chuyển sang đăng nhập ${label} bằng chuyển hướng.`, redirectError);
      return;
    }
  }

  if (err?.code === 'auth/unauthorized-domain') {
    showOAuthError('Tên miền website chưa được thêm vào Firebase Authentication > Authorized domains.', err);
    return;
  }

  if (err?.code === 'auth/operation-not-allowed') {
    showOAuthError(`Đăng nhập ${label} chưa được bật trong Firebase Authentication > Sign-in method.`, err);
    return;
  }

  showOAuthError(`Đăng nhập ${label} thất bại.`, err);
}

async function handleOAuthSignIn(provider, label) {
  authErrorEl.textContent = '';
  if (!auth || !provider) {
    authErrorEl.textContent = `Chưa cấu hình Firebase nên chưa thể đăng nhập ${label}.`;
    return;
  }

  try {
    // Start the popup synchronously in the click event to preserve the user gesture.
    const popupPromise = signInWithPopup(auth, provider);
    const result = await popupPromise;
    await processOAuthResult(result, label);
  } catch (err) {
    await handleOAuthError(err, label);
  }
}

async function handleRedirectResult() {
  if (!auth) return;

  try {
    const result = await getRedirectResult(auth);
    if (!result) {
      sessionStorage.removeItem(REDIRECT_PROVIDER_KEY);
      sessionStorage.removeItem(PENDING_FACEBOOK_CREDENTIAL_KEY);
      sessionStorage.removeItem(PENDING_FACEBOOK_EMAIL_KEY);
      return false;
    }

    const label = sessionStorage.getItem(REDIRECT_PROVIDER_KEY) ||
      (result.providerId === 'facebook.com' ? 'Facebook' : 'Google');
    sessionStorage.removeItem(REDIRECT_PROVIDER_KEY);

    const savedCredential = sessionStorage.getItem(PENDING_FACEBOOK_CREDENTIAL_KEY);
    if (savedCredential) {
      pendingFacebookCredential = OAuthProvider.credentialFromJSON(JSON.parse(savedCredential));
      pendingFacebookEmail = sessionStorage.getItem(PENDING_FACEBOOK_EMAIL_KEY) || '';
      sessionStorage.removeItem(PENDING_FACEBOOK_CREDENTIAL_KEY);
      sessionStorage.removeItem(PENDING_FACEBOOK_EMAIL_KEY);
    }

    await processOAuthResult(result, label);
    return true;
  } catch (err) {
    const label = sessionStorage.getItem(REDIRECT_PROVIDER_KEY) || 'OAuth';
    sessionStorage.removeItem(REDIRECT_PROVIDER_KEY);
    sessionStorage.removeItem(PENDING_FACEBOOK_CREDENTIAL_KEY);
    sessionStorage.removeItem(PENDING_FACEBOOK_EMAIL_KEY);
    showOAuthError(`Đăng nhập ${label} bằng chuyển hướng thất bại.`, err);
    return false;
  }
}

function bindAuthEvents() {
  togglePasswordBtn.addEventListener('click', () => {
    const isHidden = authPasswordInput.type === 'password';
    authPasswordInput.type = isHidden ? 'text' : 'password';
    eyeOpenIcon.style.display = isHidden ? 'none' : 'block';
    eyeOffIcon.style.display = isHidden ? 'block' : 'none';
    togglePasswordBtn.setAttribute('aria-label', isHidden ? 'Ẩn mật khẩu' : 'Hiện mật khẩu');
  });

  googleLoginBtn.addEventListener('click', () => handleOAuthSignIn(googleProvider, 'Google'));
  facebookLoginBtn.addEventListener('click', () => handleOAuthSignIn(facebookProvider, 'Facebook'));
  switchAuthModeBtn.addEventListener('click', () => setAuthMode(authMode === 'login' ? 'register' : 'login'));

  authFormEl.addEventListener('submit', (e) => {
    e.preventDefault();
    authErrorEl.textContent = '';

    const name = authNameInput.value.trim();
    const email = authEmailInput.value.trim().toLowerCase();
    const password = authPasswordInput.value;

    if (!email) {
      authErrorEl.textContent = 'Vui lòng nhập email hoặc tên đăng nhập.';
      authEmailInput.focus();
      return;
    }

    if (password.length < 4) {
      authErrorEl.textContent = 'Mật khẩu cần ít nhất 4 ký tự.';
      authPasswordInput.focus();
      return;
    }

    const users = getUsers();
    const passwordHash = hashPassword(password);

    if (authMode === 'register') {
      if (users.some(u => u.email === email)) {
        authErrorEl.textContent = 'Tài khoản này đã tồn tại. Hãy chuyển sang đăng nhập.';
        return;
      }

      const newUser = {
        id: 'user-' + Date.now(),
        name: name || email.split('@')[0],
        email,
        passwordHash,
        photoURL: '',
        createdAt: new Date().toISOString()
      };

      users.push(newUser);
      saveUsers(users);
      authFormEl.reset();
      resetPasswordVisibility();
      enterMainWorkspace(newUser);
    } else {
      const matched = users.find(u => u.email === email);
      if (!matched) {
        authErrorEl.textContent = 'Không tìm thấy tài khoản. Hãy bấm "Tạo tài khoản mới" ở dưới.';
        return;
      }
      if (!matched.passwordHash || matched.passwordHash !== passwordHash) {
        authErrorEl.textContent = 'Mật khẩu chưa chính xác.';
        authPasswordInput.focus();
        return;
      }

      authFormEl.reset();
      resetPasswordVisibility();
      enterMainWorkspace(matched);
    }
  });
}

function init() {
  bindAuthEvents();
  setAuthMode('login');
  if (isInAppBrowser()) {
    inAppBrowserNoticeEl.hidden = false;
  }

  const pendingOAuthRedirect = Boolean(sessionStorage.getItem(REDIRECT_PROVIDER_KEY));
  const redirectResultPromise = auth ? handleRedirectResult() : Promise.resolve();

  const savedSession = localStorage.getItem(SESSION_STORAGE_KEY);
  if (savedSession) {
    try {
      const session = JSON.parse(savedSession);
      const found = getUsers().find(u => u.id === session.userId);
      if (found) {
        enterMainWorkspace(found);
        return;
      }
    } catch {
      localStorage.removeItem(SESSION_STORAGE_KEY);
    }
  }

  if (auth) {
    onAuthStateChanged(auth, async (fbUser) => {
      if (fbUser) {
        if (pendingOAuthRedirect) {
          if (await redirectResultPromise) return;
        }
        const providerId = fbUser.providerData?.[0]?.providerId || 'oauth';
        const profile = upsertOAuthUser({
          id: `oauth-${fbUser.uid}`,
          name: fbUser.displayName || fbUser.email?.split('@')[0] || 'Người dùng',
          email: fbUser.email || `${fbUser.uid}@oauth.local`,
          photoURL: extractPhotoURL(fbUser),
          provider: providerId
        });
        enterMainWorkspace(profile);
      }
    });
  }
}

init();
