# Task Grade — Create. Submit. Evaluate. 🚀

**Task Grade** is a modern, responsive, full-stack assessment and proctoring platform for exams, assignments, and activities built with **React 19**, **Vite 8**, **Firebase 12**, and **MediaPipe Tasks Vision**. It provides intuitive workflows for educators/admins to create multi-part activities, design rich MCQ and written questions, configure on-device exam monitoring, grade submissions, and collaborate with co-admins.

---

## ✨ Features

### 🔐 Authentication & Profile System
- **Google & Email Authentication**: Secure login, signup, and Google OAuth integration powered by Firebase Auth.
- **Email Verification**: Resend verification link flow with active cooldown timer logic.
- **Profile Management**: Profile picture upload with automatic client-side image compression, full name, gender, and date of birth updates.

### ⚡ Activity Creator Wizard & Collaboration
- **Streamlined Creation Wizard**: Basic Information → Question Creation → Participant Form Setup → Permanent Link Sharing.
- **Flexible Purpose Modes**: Create **Exams**, **Assignments**, **Custom**, or **Other** activities.
- **Time Configurations**: Support for "Start when user begins", "Start when link is shared", "Individual question time", or "No time limit".
- **Multi-Part Navigation Modes**: Support for Sequential (Part A → B → C), Free navigation between parts, or Individual Part Time limits.
- **Scoring & Penalties**: Configurable total marks, optional compulsory exam marks, negative marking values (e.g. -0.25, -0.5), and percentage score display toggles.
- **Multi-Admin Collaboration**: Role-based admin invitations with granular permissions (Edit, Question Generation, Participant Form Generation, Evaluation, Preview).

### 🛡️ On-Device Exam Proctoring & Restrictions
- **100% Local AI Monitoring** (`@mediapipe/tasks-vision` + Web Worker):
  - **Face & Partial-Face Tracking**: BlazeFace Full-Range with multi-scale adaptive edge/corner cropping and temporal track confirmation.
  - **Independent Person & Smart-Device Detection**: EfficientDet-Lite0 INT8 running in a dedicated Web Worker with multi-scale tiling and photo-on-screen spoof verification.
  - **Independent Camera States**: Separates `NO_PERSON_DETECTED`, `FACE_OBSTRUCTED`, `FACE_NOT_VISIBLE`, `CAMERA_OBSTRUCTED`, and `CAMERA_UNAVAILABLE` without stale-track false positives.
  - **Local Participant Identity Verification**: In-memory MobileNetV3-Small embeddings with multi-sample enrollment, quality/pitch/blur gates, and temporal confirmation (zero biometric data stored or uploaded).
  - **Repeating Warning Popups**: Priority-queued 2-second warning popups with independent per-condition reminder schedules and automatic recovery cleanup.
- **Tab & Application Focus Monitoring**:
  - Detects browser tab switches (`TAB_SWITCHED`), desktop app/window switches (`WINDOW_FOCUS_LOST`), browser minimization, and focus return (`WINDOW_FOCUS_RESTORED`) with simultaneous-event deduplication.
  - Supports **Re-register & Continue**, **Restart Activity**, **Pause Activity for a Configured Duration** (focus-aware monotonic timer that counts down only after the participant returns to the exam), and **Block User**.
- **Paste Protection**: Optional **Turn Off Paste** restriction on participant answer fields.

### 📝 Question Editors & Paper Uploads
- **Full-Screen MCQ Editor**: Dedicated full-screen MCQ editor with live option selector, toggle for multiple correct choices, answer explanation/description box, and drag/click image & PDF file attachments.
- **Written & Paper Questions**: Support for open-ended written questions, uploaded PDF/image question papers, and customizable instructions.
- **Multi-File Media Support**: Attach multiple images or PDF reference documents per question with SVG Replace & Remove actions and in-browser previewing.

### 📋 Participant Details Form & Link Sharing
- **Custom Participant Registration**: Presets for Roll Number, Registration Number, Class, Section, Student ID, Email Address, or custom detail fields before taking an activity.
- **Permanent Activity & Answer-Sheet Links**: Shareable activity URLs and tokenized Common/Individual answer-sheet review links.

### 📊 Dashboard & Real-Time Grading
- **Dual Section View**: Unified Admin and User sections with time-based greetings and daily motivational quotes.
- **Activity Lifecycle Management**: Categorized **Active** (live/scheduled) vs **Completed** (finished/expired) activity sections with status tracking.
- **Submission Checking & Grading**: Interactive submission inspection for admins to review participant answers, award partial/full marks, write custom feedback, and publish final results.

### 📱 Responsive UI/UX System
- **Universal Adaptability**: Engineered to adapt across mobile phones (320px+), tablets, laptops, desktop monitors, and ultrawide displays (2560px+).

---

## 🛠️ Tech Stack

- **Frontend**: React 19, JavaScript (ES6+), Vanilla CSS3 (Custom Design System with CSS Variables)
- **Build Tool**: Vite 8
- **On-Device Computer Vision**: `@mediapipe/tasks-vision` (FaceDetector, ObjectDetector, ImageEmbedder) + Web Workers
- **Backend & Storage**: Firebase Authentication, Cloud Firestore, Firebase Storage
- **Testing & Quality**: Node.js Built-in Test Runner (`node --test`), ESLint 10

---

## 📁 Project Structure

```
Task-Grade/
├── public/                        # Static assets (favicon, icons)
├── src/
│   ├── assets/                    # App media assets
│   ├── components/
│   │   ├── Admin/                 # Admin Dashboard, Wizard, Editors, Submissions
│   │   ├── Auth/                  # Login, Register, VerifyEmail
│   │   ├── Profile/               # CompleteProfile, ProfileModal
│   │   └── Student/               # StudentActivityScreen, ExamProctoringMonitor, AttendancePaper
│   ├── hooks/                     # Custom React hooks (useTabRestrictionMonitor)
│   ├── pages/                     # Route pages (Dashboard, AccessDenied, NotFound)
│   ├── router/                    # Client-side router & RBAC utilities
│   ├── services/                  # Firebase & local proctoring model services
│   ├── utils/                     # Lifecycle, monitoring, timer state machine & helpers
│   │   └── detection/             # Trackers, frameScheduler, warningManager, popupScheduler
│   ├── workers/                   # Web Workers (proctoringWorker.js)
│   ├── App.css                    # Component-level styles & responsive media queries
│   ├── App.jsx                    # Main app router & session controller
│   ├── firebase.js                # Firebase SDK initialization
│   ├── index.css                  # Design system CSS tokens & global resets
│   └── main.jsx                   # App entry point
├── tests/                         # Unit & integration test suites
├── firestore.rules                # Firestore security rules
├── eslint.config.js               # ESLint configuration
├── package.json                   # Project dependencies & scripts
└── vite.config.js                 # Vite build configuration
```

---

## 🚀 Getting Started

### Prerequisites

- **Node.js** (v18.0.0 or higher recommended)
- **npm**

### Installation & Commands

1. **Clone the repository**:
   ```bash
   git clone https://github.com/ganeshnanda120/Task-Grade.git
   cd "Task-Grade"
   ```

2. **Install dependencies**:
   ```bash
   npm install
   ```

3. **Start the development server**:
   ```bash
   npm run dev
   ```

4. **Run automated tests**:
   ```bash
   npm test
   ```

5. **Run ESLint check**:
   ```bash
   npm run lint
   ```

6. **Build for production**:
   ```bash
   npm run build
   ```

---

## 📄 License

This project is created for educational and activity management purposes. All rights reserved.
