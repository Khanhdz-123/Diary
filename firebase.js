import { getApp, getApps, initializeApp } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js';
import { getAuth } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-auth.js';
import { getFirestore } from 'https://www.gstatic.com/firebasejs/13.4.0/firebase-firestore.js';

const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyDuwXJDOXcL5-39e5eWuK6slSNooK-nYoM',
  authDomain: 'diary-88256.firebaseapp.com',
  projectId: 'diary-88256',
  storageBucket: 'diary-88256.firebasestorage.app',
  messagingSenderId: '981189600908',
  appId: '1:981189600908:web:00a74c3ded05dfb573bda9',
  measurementId: 'G-CEVCV6RNQT'
};

const app = getApps().length ? getApp() : initializeApp(FIREBASE_CONFIG);

export const auth = getAuth(app);
export const db = getFirestore(app);
