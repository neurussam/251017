import React, { useState, useEffect, useCallback } from 'react';
import { initializeApp } from 'firebase/app';
import { getAuth, signInAnonymously, signInWithCustomToken, onAuthStateChanged, signOut } from 'firebase/auth';
import { getFirestore, doc, getDoc, addDoc, setDoc, updateDoc, deleteDoc, onSnapshot, collection, query, where, getDocs, serverTimestamp } from 'firebase/firestore';

// --- Global Variable Initialization (Mandatory) ---

// ***************************************************************
// [필수: 외부 배포용 설정]
// 1단계에서 Firebase 콘솔을 통해 얻은 실제 설정 값으로 아래 YOUR_XXX 부분을 모두 교체하세요.
// ***************************************************************
// NOTE: 아래 코드는 이미 실제 키로 업데이트 되었다고 가정하고 진행합니다.

// 1. 실제 Firebase Config를 정의합니다.
const REAL_FIREBASE_CONFIG = {
    apiKey: "YOUR_ACTUAL_FIREBASE_API_KEY", // <--- 🔑 여기에 실제 API 키를 입력하세요.
    authDomain: "YOUR_AUTH_DOMAIN.firebaseapp.com",
    projectId: "YOUR_PROJECT_ID",           // <--- 📝 여기에 실제 프로젝트 ID를 입력하세요.
    storageBucket: "YOUR_STORAGE_BUCKET.appspot.com",
    messagingSenderId: "YOUR_MESSAGING_SENDER_ID",
    appId: "YOUR_APP_ID",                   // <--- 🆔 여기에 실제 앱 ID를 입력하세요.
    // measurementId: "YOUR_MEASUREMENT_ID" // 선택 사항
};

// 2. 전역 변수를 정의합니다.
const appId = REAL_FIREBASE_CONFIG.projectId; 
const firebaseConfig = REAL_FIREBASE_CONFIG; // <-- firebaseConfig 정의를 명확히 합니다.
const initialAuthToken = null;
const apiKey = ""; // Gemini API Key will be handled by the deployment environment

// 3. Firebase 앱을 전역으로 초기화하여 useEffect 내에서 사용할 수 있도록 합니다.
let app;
try {
    app = initializeApp(firebaseConfig);
} catch (error) {
    // 이미 초기화된 경우를 대비하여 에러 처리를 추가할 수 있지만, 여기서는 간단히 처리합니다.
    console.error("Firebase App Initialization Error (Check config):", error);
}

// --------------------------------------------------


// --- Utility Functions ---

/**
 * Executes a fetch request with exponential backoff for resilience.
 * @param {string} url - API endpoint URL.
 * @param {object} options - Fetch request options (method, headers, body).
 * @param {number} maxRetries - Maximum number of retries.
 */
async function fetchWithRetry(url, options, maxRetries = 5) {
    for (let i = 0; i < maxRetries; i++) {
        try {
            const response = await fetch(url, options);
            if (response.ok) {
                return response;
            } else if (response.status === 429) {
                // Too Many Requests, wait and retry
                const delay = Math.pow(2, i) * 1000 + Math.random() * 1000;
                console.warn(`Rate limit hit, retrying in ${delay / 1000}s...`);
                await new Promise(resolve => setTimeout(resolve, delay));
            } else {
                // Other HTTP error
                throw new Error(`HTTP error! status: ${response.status}`);
            }
        } catch (error) {
            if (i === maxRetries - 1) {
                console.error("Fetch failed after multiple retries:", error);
                throw error;
            }
            const delay = Math.pow(2, i) * 1000 + Math.random() * 1000;
            console.warn(`Fetch error, retrying in ${delay / 1000}s...`);
            await new Promise(resolve => setTimeout(resolve, delay));
        }
    }
}


// --- Main Application Component ---
const App = () => {
    // Firebase State
    const [db, setDb] = useState(null);
    const [auth, setAuth] = useState(null);
    const [userId, setUserId] = useState(null);
    const [isAuthReady, setIsAuthReady] = useState(false);

    // App State
    const [currentScreen, setCurrentScreen] = useState('Login'); // Login, Main, Evaluate, ViewFeedback
    const [loginUser, setLoginUser] = useState(null); // { grade, classNum, number, name, password }
    const [feedbackData, setFeedbackData] = useState([]); // All feedback relevant to the user's class
    const [aiSummary, setAiSummary] = useState(null); // { strengths, improvements }
    const [isLoading, setIsLoading] = useState(false);
    const [errorMessage, setErrorMessage] = useState('');

    // --- Hooks moved from renderLogin/renderEvaluate to top level (FIX for Hook rules) ---
    // State for Login Form
    const [loginInputs, setLoginInputs] = useState({
        grade: '', classNum: '', number: '', name: '', password: ''
    });

    // State for Evaluate Form (Presenter Info)
    const [presenterInputs, setPresenterInputs] = useState({
        presenterGrade: '', presenterClassNum: '', presenterName: ''
    });
    
    // State for Evaluate Form (Feedback Content)
    const [feedback, setFeedback] = useState({
        goodPoints: '', advice: ''
    });
    // -----------------------------------------------------------------------------------


    // --- Firebase Initialization and Auth ---
    useEffect(() => {
        // Firebase Config 유효성 검사
        if (!firebaseConfig.apiKey || firebaseConfig.apiKey.includes('YOUR_')) {
            setErrorMessage("Firebase 설정 정보가 누락되었거나 유효하지 않습니다. 실제 키로 교체 후 외부 배포를 진행하세요.");
            setIsAuthReady(true); 
            return;
        }
        
        // 전역 'app' 변수가 초기화되지 않았거나 유효하지 않을 경우 대비
        if (!app) {
            setErrorMessage("Firebase 앱 초기화에 실패했습니다. 키를 확인해 주세요.");
            setIsAuthReady(true); 
            return;
        }

        try {
            const firestore = getFirestore(app);
            const authentication = getAuth(app);
            setDb(firestore);
            setAuth(authentication);

            onAuthStateChanged(authentication, async (user) => {
                if (user) {
                    setUserId(user.uid);
                } else {
                    // initialAuthToken이 null이므로 signInAnonymously를 시도합니다.
                    await signInAnonymously(authentication); 
                }
                setIsAuthReady(true);
            });
        } catch (error) {
            console.error("Firebase initialization/auth failed:", error);
            setErrorMessage(`Firebase 서비스 초기화 중 오류가 발생했습니다: ${error.message}`);
            setIsAuthReady(true);
        }
    }, []);

    // --- Firestore Path Helper (Public data for peer review) ---
    const getCollectionRef = useCallback((collectionName) => {
        if (!db) return null;
        // Using public data path since all students in the class need to read results and submit feedback
        return collection(db, 'artifacts', appId, 'public', 'data', collectionName);
    }, [db]);

    // --- Data Listener (Fetch all feedback) ---
    useEffect(() => {
        if (!isAuthReady || !db || errorMessage) return; // Stop if auth is not ready or if there's an initialization error

        const collectionRef = getCollectionRef('peer_feedback');
        if (!collectionRef) return;

        // Listen to all feedback documents for simplicity in a small-scale class app
        const q = query(collectionRef);

        const unsubscribe = onSnapshot(q, (snapshot) => {
            const data = snapshot.docs.map(doc => ({
                id: doc.id,
                ...doc.data()
            }));
            // Sort by latest feedback first
            data.sort((a, b) => (b.timestamp?.seconds || 0) - (a.timestamp?.seconds || 0));
            setFeedbackData(data);
        }, (error) => {
            console.error("Error fetching feedback:", error);
            setErrorMessage("피드백 데이터를 불러오는 중 오류가 발생했습니다.");
        });

        return () => unsubscribe();
    }, [isAuthReady, db, getCollectionRef, errorMessage]);

    // --- AI Summarization Function ---
    const summarizeFeedback = useCallback(async (presenterName, user) => {
        if (!user) return;
        setIsLoading(true);
        setErrorMessage('');
        setAiSummary(null);

        // 1. Filter feedback for the current presenter
        const relevantFeedback = feedbackData.filter(f =>
            f.presenterName === presenterName &&
            String(f.presenterGrade) === String(user.grade) && // Ensure type consistency
            String(f.presenterClassNum) === String(user.classNum)
        );

        if (relevantFeedback.length === 0) {
            setErrorMessage("평가 내용이 없어 요약을 생성할 수 없습니다.");
            setIsLoading(false);
            return;
        }

        // 2. Prepare text input for the AI
        const goodPointsText = relevantFeedback.map(f => f.goodPoints).join('\n---\n');
        const adviceText = relevantFeedback.map(f => f.advice).join('\n---\n');

        const systemPrompt = `당신은 학생들의 발표 동료 평가를 요약하는 교육 보조 AI입니다. 아래 제공된 긍정적인 피드백과 건설적인 조언을 분석하여 발표자에게 제시할 수 있는 최종 요약본을 한국어 JSON 형식으로 생성하세요.

        1. 'strengths' (장점): 제공된 모든 긍정적인 피드백을 종합하여, 발표자가 가장 잘한 1~2가지 주요 장점을 포괄하는 하나의 간결하고 격려적인 문단으로 요약하세요.
        2. 'improvements' (노력할점): 제공된 모든 조언을 종합하여, 발표자가 앞으로 발전할 수 있도록 돕는 1가지의 명확한 개선 방향을 제시하는 하나의 간결한 문단으로 요약하세요. 조언은 구체적이고 건설적이어야 합니다.
        
        응답은 오직 JSON 객체 형태여야 하며, 다른 설명은 포함하지 마세요.`;

        const userQuery = `--- 긍정적인 피드백 (goodPoints) ---\n${goodPointsText}\n\n--- 건설적인 조언 (advice) ---\n${adviceText}`;

        const apiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-09-2025:generateContent?key=${apiKey}`;

        try {
            const payload = {
                contents: [{ parts: [{ text: userQuery }] }],
                systemInstruction: { parts: [{ text: systemPrompt }] },
                generationConfig: {
                    responseMimeType: "application/json",
                    responseSchema: {
                        type: "OBJECT",
                        properties: {
                            "strengths": { "type": "STRING", description: "내 발표의 장점을 요약한 하나의 문단" },
                            "improvements": { "type": "STRING", description: "앞으로 노력할 점을 요약한 하나의 문단" }
                        },
                        propertyOrdering: ["strengths", "improvements"]
                    }
                }
            };

            const response = await fetchWithRetry(apiUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload)
            });

            const result = await response.json();
            const jsonText = result.candidates?.[0]?.content?.parts?.[0]?.text;

            if (jsonText) {
                const summary = JSON.parse(jsonText);
                setAiSummary({
                    strengths: summary.strengths,
                    improvements: summary.improvements
                });
            } else {
                setErrorMessage("AI 요약 응답이 유효하지 않습니다.");
            }
        } catch (error) {
            console.error("Gemini API call failed:", error);
            setErrorMessage("AI 요약 생성 중 오류가 발생했습니다.");
        } finally {
            setIsLoading(false);
        }
    }, [feedbackData, setAiSummary, setIsLoading, setErrorMessage, loginUser]);
    
    // --- Hook to trigger AI Summary when viewing results (FIX for Hook rules) ---
    useEffect(() => {
        if (currentScreen === 'ViewFeedback' && loginUser && feedbackData.length > 0 && !aiSummary && !isLoading) {
            // Filter only the current user's feedback to check count correctly
            const myFeedback = feedbackData.filter(f =>
                f.presenterName === loginUser.name &&
                String(f.presenterGrade) === String(loginUser.grade) && 
                String(f.presenterClassNum) === String(loginUser.classNum)
            );
            
            if (myFeedback.length > 0) {
                 // Pass necessary data to the useCallback function
                summarizeFeedback(loginUser.name, loginUser);
            } else {
                // If there's no feedback, ensure no summary is shown and error is cleared
                setAiSummary(null); 
                setErrorMessage('');
            }
        } else if (currentScreen !== 'ViewFeedback') {
            // Reset AI summary when navigating away
            setAiSummary(null);
        }
    }, [currentScreen, loginUser, feedbackData, aiSummary, isLoading, summarizeFeedback]);


    // --- UI Render Functions ---

    // 1. 시작화면: 로그인
    const renderLogin = () => {
        // Hooks (useState) were moved to the top level of the App component.

        const handleChange = (e) => {
            const { name, value } = e.target;
            setLoginInputs(prev => ({ ...prev, [name]: value }));
        };

        const handleSubmit = () => {
            const { grade, classNum, number, name, password } = loginInputs;
            if (!grade || !classNum || !number || !name || password.length !== 4) {
                setErrorMessage('모든 정보를 정확히 입력하고 비밀번호는 4자리여야 합니다.');
                return;
            }
            // Ensure inputs are converted to strings for consistent Firestore saving/comparison
            const validatedLoginUser = {
                grade: String(grade), 
                classNum: String(classNum), 
                number: String(number), 
                name: name, 
                password: password
            };
            setLoginUser(validatedLoginUser);
            setCurrentScreen('Main');
            setErrorMessage('');
        };

        const inputClass = "w-full p-3 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500";

        return (
            <div className="max-w-md mx-auto p-8 bg-white shadow-2xl rounded-xl">
                <h1 className="text-3xl font-extrabold text-indigo-700 mb-6 text-center">친구들과 함께 성장해요</h1>
                <div className="space-y-4">
                    <input
                        className={inputClass}
                        name="grade"
                        type="number"
                        placeholder="학년 (예: 1)"
                        value={loginInputs.grade}
                        onChange={handleChange}
                    />
                    <input
                        className={inputClass}
                        name="classNum"
                        type="number"
                        placeholder="반 (예: 3)"
                        value={loginInputs.classNum}
                        onChange={handleChange}
                    />
                    <input
                        className={inputClass}
                        name="number"
                        type="number"
                        placeholder="번호 (예: 15)"
                        value={loginInputs.number}
                        onChange={handleChange}
                    />
                    <input
                        className={inputClass}
                        name="name"
                        type="text"
                        placeholder="이름 (예: 홍길동)"
                        value={loginInputs.name}
                        onChange={handleChange}
                    />
                    <input
                        className={inputClass}
                        name="password"
                        type="password"
                        maxLength="4"
                        placeholder="비밀번호 4자리 설정"
                        value={loginInputs.password}
                        onChange={handleChange}
                    />
                </div>
                {errorMessage && <p className="text-red-600 mt-4 text-sm text-center font-medium">{errorMessage}</p>}
                <button
                    onClick={handleSubmit}
                    className="w-full mt-6 bg-indigo-600 text-white font-bold py-3 rounded-xl hover:bg-indigo-700 transition duration-150 shadow-md"
                >
                    확인
                </button>
            </div>
        );
    };

    // 2. 메인 화면
    const renderMain = () => {
        if (!loginUser) return null;

        const displayName = `${loginUser.grade}학년 ${loginUser.classNum}반 ${loginUser.number}번 ${loginUser.name}`;
        
        return (
            <div className="max-w-lg mx-auto p-8 bg-white shadow-2xl rounded-xl">
                <div className="text-center mb-6">
                    <h1 className="text-3xl font-extrabold text-indigo-700">친구들과 함께 성장해요</h1>
                    <p className="mt-2 text-gray-600 font-medium">로그인 정보: {displayName}</p>
                </div>
                <div className="space-y-4">
                    <button
                        onClick={() => {setCurrentScreen('Evaluate'); setErrorMessage('');}}
                        className="w-full bg-green-500 text-white font-bold py-5 rounded-xl hover:bg-green-600 transition duration-150 text-xl shadow-lg transform hover:scale-[1.02]"
                    >
                        친구 발표를 들어요 (동료 평가)
                    </button>
                    <button
                        onClick={() => {setCurrentScreen('ViewFeedback'); setErrorMessage('');}}
                        className="w-full bg-blue-500 text-white font-bold py-5 rounded-xl hover:bg-blue-600 transition duration-150 text-xl shadow-lg transform hover:scale-[1.02]"
                    >
                        친구가 본 나의 발표 (AI 요약 확인)
                    </button>
                </div>
                <button
                    onClick={() => { setLoginUser(null); setCurrentScreen('Login'); setAiSummary(null); setErrorMessage(''); }}
                    className="w-full mt-6 text-sm text-gray-500 hover:text-red-500"
                >
                    로그아웃
                </button>
            </div>
        );
    };

    // 3. 친구 발표 평가 (Evaluate)
    const renderEvaluate = () => {
        if (!loginUser) { setCurrentScreen('Login'); return null; }

        // Hooks (useState) for presenterInputs and feedback were moved to the top level.

        const handlePresenterChange = (e) => {
            const { name, value } = e.target;
            setPresenterInputs(prev => ({ ...prev, [name]: value }));
        };

        const handleFeedbackChange = (e) => {
            const { name, value } = e.target;
            if (value.length <= 200) {
                setFeedback(prev => ({ ...prev, [name]: value }));
            }
        };

        const handleSubmit = async () => {
            const { presenterGrade, presenterClassNum, presenterName } = presenterInputs;
            const { goodPoints, advice } = feedback;

            if (!presenterGrade || !presenterClassNum || !presenterName || !goodPoints.trim() || !advice.trim()) {
                setErrorMessage('발표자 정보와 두 문항의 답변을 모두 입력해주세요.');
                return;
            }
            
            // Validate inputs and ensure string type for Firestore consistency
            const presenterGradeStr = String(presenterGrade);
            const presenterClassNumStr = String(presenterClassNum);
            const loginGradeStr = String(loginUser.grade);
            const loginClassNumStr = String(loginUser.classNum);

            // Simple check to prevent self-evaluation
            const isSelfEvaluating = (
                loginUser.name === presenterName && 
                loginGradeStr === presenterGradeStr && 
                loginClassNumStr === presenterClassNumStr
            );

            if (isSelfEvaluating) {
                setErrorMessage('자기 자신을 평가할 수 없습니다.');
                return;
            }

            setIsLoading(true);
            setErrorMessage('');

            try {
                await addDoc(getCollectionRef('peer_feedback'), {
                    // 평가자 정보 (로그인 시 String으로 저장됨)
                    evaluatorGrade: loginUser.grade,
                    evaluatorClassNum: loginUser.classNum,
                    evaluatorName: loginUser.name,
                    // 발표자 정보 (String으로 변환하여 저장)
                    presenterGrade: presenterGradeStr,
                    presenterClassNum: presenterClassNumStr,
                    presenterName: presenterName,
                    // 피드백 내용
                    goodPoints: goodPoints.trim(),
                    advice: advice.trim(),
                    timestamp: serverTimestamp(),
                });
                
                setCurrentScreen('Main');
                // Reset evaluation state after successful submission
                setPresenterInputs({ presenterGrade: '', presenterClassNum: '', presenterName: '' });
                setFeedback({ goodPoints: '', advice: '' });
                
                // Show success message (using alert for simple feedback)
                // NOTE: In a real app, use a custom modal instead of alert().
                alert("평가 제출이 완료되었습니다!"); 
            } catch (error) {
                console.error("Error adding document: ", error);
                setErrorMessage('평가 제출 중 오류가 발생했습니다.');
            } finally {
                setIsLoading(false);
            }
        };

        const inputClass = "w-full p-3 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 mb-3";
        const textareaClass = "w-full p-3 border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 resize-none";

        return (
            <div className="max-w-xl mx-auto p-8 bg-white shadow-2xl rounded-xl">
                <h2 className="text-2xl font-bold text-indigo-700 mb-6 text-center">친구 발표를 들어요</h2>
                <button onClick={() => setCurrentScreen('Main')} className="text-indigo-500 hover:text-indigo-700 mb-4 flex items-center">
                    <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5 mr-1" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M12.707 5.293a1 1 0 010 1.414L9.414 10l3.293 3.293a1 1 0 01-1.414 1.414l-4-4a1 1 0 010-1.414l4-4a1 1 0 011.414 0z" clipRule="evenodd" /></svg>
                    메인으로 돌아가기
                </button>

                <div className="mb-6 p-4 bg-indigo-50 rounded-lg border-l-4 border-indigo-400">
                    <p className="font-semibold text-indigo-700">평가자 정보 (나):</p>
                    <p className="text-sm text-indigo-600">{loginUser.grade}학년 {loginUser.classNum}반 {loginUser.number}번 {loginUser.name}</p>
                </div>

                <div className="mb-6 p-4 border border-gray-200 rounded-lg">
                    <p className="font-semibold text-gray-700 mb-2">발표자 정보 입력:</p>
                    <div className="grid grid-cols-3 gap-2">
                        <input name="presenterGrade" type="number" placeholder="학년" className={inputClass} value={presenterInputs.presenterGrade} onChange={handlePresenterChange} />
                        <input name="presenterClassNum" type="number" placeholder="반" className={inputClass} value={presenterInputs.presenterClassNum} onChange={handlePresenterChange} />
                        <input name="presenterName" type="text" placeholder="이름" className={inputClass} value={presenterInputs.presenterName} onChange={handlePresenterChange} />
                    </div>
                </div>

                <div className="space-y-6">
                    <div>
                        <label className="block text-gray-700 font-bold mb-2">
                            1. 친구의 발표에서 좋았던 점을 1~2가지 적어주세요.
                        </label>
                        <textarea
                            name="goodPoints"
                            rows="4"
                            className={textareaClass}
                            value={feedback.goodPoints}
                            onChange={handleFeedbackChange}
                            placeholder="최대 200자 이내로 작성해주세요."
                        ></textarea>
                        <p className="text-right text-xs text-gray-500">{feedback.goodPoints.length} / 200자</p>
                    </div>

                    <div>
                        <label className="block text-gray-700 font-bold mb-2">
                            2. 친구가 더 발전하기 위한 조언을 1가지 적어주세요.
                        </label>
                        <textarea
                            name="advice"
                            rows="4"
                            className={textareaClass}
                            value={feedback.advice}
                            onChange={handleFeedbackChange}
                            placeholder="최대 200자 이내로 작성해주세요. 구체적일수록 도움이 됩니다."
                        ></textarea>
                        <p className="text-right text-xs text-gray-500">{feedback.advice.length} / 200자</p>
                    </div>
                </div>
                
                {errorMessage && <p className="text-red-600 mt-6 text-center font-medium">{errorMessage}</p>}
                
                <button
                    onClick={handleSubmit}
                    disabled={isLoading}
                    className="w-full mt-6 bg-green-600 text-white font-bold py-3 rounded-xl hover:bg-green-700 transition duration-150 shadow-lg disabled:bg-gray-400 flex items-center justify-center"
                >
                    {isLoading ? (
                        <>
                            <svg className="animate-spin -ml-1 mr-3 h-5 w-5 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
                            제출 중...
                        </>
                    ) : (
                        "입력 완료 및 제출"
                    )}
                </button>
            </div>
        );
    };

    // 4. 나의 발표 결과 확인 (ViewFeedback)
    const renderViewFeedback = () => {
        if (!loginUser) { setCurrentScreen('Login'); return null; }

        // Filter feedback where the logged-in user is the presenter
        const myFeedback = feedbackData.filter(f =>
            f.presenterName === loginUser.name &&
            String(f.presenterGrade) === String(loginUser.grade) && // Ensure type consistency for comparison
            String(f.presenterClassNum) === String(loginUser.classNum)
        );

        // NOTE: AI summarization logic (useEffect) was moved to the top level of the App component.

        const displayName = `${loginUser.grade}학년 ${loginUser.classNum}반 ${loginUser.name}`;
        const totalFeedbackCount = myFeedback.length;

        return (
            <div className="max-w-xl mx-auto p-8 bg-white shadow-2xl rounded-xl">
                <h2 className="text-2xl font-bold text-blue-700 mb-6 text-center">친구가 본 나의 발표</h2>
                <button onClick={() => setCurrentScreen('Main')} className="text-blue-500 hover:text-blue-700 mb-4 flex items-center">
                    <svg xmlns="http://www.w3.org/2000/svg" className="h-5 w-5 mr-1" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M12.707 5.293a1 1 0 010 1.414L9.414 10l3.293 3.293a1 1 0 01-1.414 1.414l-4-4a1 1 0 010-1.414l4-4a1 1 0 011.414 0z" clipRule="evenodd" /></svg>
                    메인으로 돌아가기
                </button>

                <div className="mb-6 p-4 bg-blue-50 rounded-lg border-l-4 border-blue-400">
                    <p className="font-semibold text-blue-700">발표자 (나):</p>
                    <p className="text-sm text-blue-600">{displayName} (총 {totalFeedbackCount}건의 피드백)</p>
                </div>
                
                {errorMessage && <p className="text-red-600 mt-4 text-center font-medium">{errorMessage}</p>}

                {/* Case 1: No Feedback */}
                {totalFeedbackCount === 0 && (
                    <div className="text-center p-10 border border-dashed border-gray-300 rounded-lg bg-gray-50">
                        <p className="text-lg font-semibold text-gray-500">결과를 확인할 수 없습니다.</p>
                        <p className="text-gray-400 mt-2">다른 친구들의 평가가 아직 도착하지 않았습니다.</p>
                    </div>
                )}

                {/* Case 2: Loading/Processing AI Summary */}
                {totalFeedbackCount > 0 && isLoading && (
                    <div className="text-center p-10">
                        <svg className="animate-spin mx-auto h-8 w-8 text-blue-500" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
                        <p className="mt-4 text-blue-600 font-semibold">AI가 피드백을 요약하는 중입니다...</p>
                        <p className="text-sm text-gray-500">잠시만 기다려 주세요. (총 {totalFeedbackCount}건 분석 중)</p>
                    </div>
                )}

                {/* Case 3: Display AI Summary */}
                {aiSummary && !isLoading && (
                    <div className="space-y-6">
                        <div className="bg-green-50 p-6 rounded-lg shadow-lg border-2 border-green-300">
                            <h3 className="text-xl font-extrabold text-green-700 mb-2 flex items-center">
                                내 발표의 장점:
                                <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6 ml-2" viewBox="0 0 20 20" fill="currentColor"><path fillRule="evenodd" d="M10 18a8 8 0 100-16 8 8 0 000 16zm3.707-9.293a1 1 0 00-1.414-1.414L9 10.586 7.707 9.293a1 1 0 00-1.414 1.414l2 2a1 1 0 001.414 0l4-4z" clipRule="evenodd" /></svg>
                            </h3>
                            <p className="text-gray-800 leading-relaxed whitespace-pre-wrap">{aiSummary.strengths}</p>
                        </div>
                        <div className="bg-yellow-50 p-6 rounded-lg shadow-lg border-2 border-yellow-300">
                            <h3 className="text-xl font-extrabold text-yellow-700 mb-2 flex items-center">
                                내가 앞으로 더 노력할 점:
                                <svg xmlns="http://www.w3.org/2000/svg" className="h-6 w-6 ml-2" viewBox="0 0 20 20" fill="currentColor"><path d="M10 18a8 8 0 100-16 8 8 0 000 16zM9.555 7.168A1 1 0 008 8v4a1 1 0 001.555.832l3-2a1 1 0 000-1.664l-3-2z" /></svg>
                            </h3>
                            <p className="text-gray-800 leading-relaxed whitespace-pre-wrap">{aiSummary.improvements}</p>
                        </div>
                    </div>
                )}
            </div>
        );
    };

    // --- Main App Logic ---
    const renderScreen = () => {
        // Show loading/error screen if not ready
        if (!isAuthReady) {
            return (
                <div className="flex items-center justify-center min-h-screen bg-gray-100">
                    <div className="text-center p-8 bg-white rounded-xl shadow-lg">
                        {errorMessage ? (
                            <>
                                <p className="text-xl font-bold text-red-600">오류 발생</p>
                                <p className="mt-2 text-red-500">{errorMessage}</p>
                                <p className="mt-4 text-sm text-gray-500">콘솔(Console)에서 자세한 오류를 확인할 수 있습니다.</p>
                            </>
                        ) : (
                            <>
                                <p className="text-lg text-gray-700">시스템 로딩 중...</p>
                                <svg className="animate-spin mt-4 mx-auto h-6 w-6 text-indigo-500" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle><path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg>
                            </>
                        )}
                    </div>
                </div>
            );
        }

        // If ready, render the appropriate screen
        switch (currentScreen) {
            case 'Login':
                return renderLogin();
            case 'Main':
                return renderMain();
            case 'Evaluate':
                return renderEvaluate();
            case 'ViewFeedback':
                return renderViewFeedback();
            default:
                return renderLogin();
        }
    };

    return (
        <div className="min-h-screen bg-gray-100 flex items-center justify-center p-4">
            {renderScreen()}
        </div>
    );
};

export default App;
