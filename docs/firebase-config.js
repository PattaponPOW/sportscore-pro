// นำค่า firebaseConfig จาก Firebase Console -> Project Settings -> Your apps (Web App) มาวางแทนที่ด้านล่างนี้
export const firebaseConfig = {
  apiKey: "AIzaSyCq1zByIQsCfso5j5Jtj58sTuflCVjr0Lw",
  authDomain: "sportscore-pro.firebaseapp.com",
  projectId: "sportscore-pro",
  storageBucket: "sportscore-pro.firebasestorage.app",
  messagingSenderId: "710218945042",
  appId: "1:710218945042:web:0ac803bf6b69546349fecb",
  measurementId: "G-SC0GGGK07G"
};

export const isFirebaseConfigured =
  firebaseConfig.apiKey && firebaseConfig.apiKey !== "YOUR_API_KEY";
