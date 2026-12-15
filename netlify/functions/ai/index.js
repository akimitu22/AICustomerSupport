// netlify/functions/ai/index.js
import axios from 'axios';
import fs from 'fs';
import path from 'path';

// JSONファイルから直接QandA情報を読み込み
import qandaData from './QandA.json' with { type: 'json' };
import { speechCorrectionDict, personHintRe } from '../utils/speechMap.js';   
const kindergartenQA = qandaData.kindergartenQA;

// 質問の文脈はモデルに渡し、回答に残った正式名や質問からの園名の引用だけを整える。
function formatSchoolName(answer, question) {
  const text = answer.replace(/(?:ホザナ|ほざな)\s*(?:幼稚園|ようちえん|ヨウチエン)/gu, '当園');
  return text.replace(
    /(^|[「『（。、！？\s])([\p{L}\p{N}ー・○〇]{1,24}?\s*(?:幼稚園|ようちえん|ヨウチエン))(?=の|で|は|へ|が|に|を|と|も|から|なら|[」』）、。！？\s]|$)/gu,
    (match, boundary, name) => {
      // 「近くの幼稚園」「初めて幼稚園へ」など、修飾語や前の文節は消さない。
      if (/(?:の|て|は|が|に|で|を|へ|と|も|ある|する|いる|幼稚園)\s*(?:幼稚園|ようちえん|ヨウチエン)$/u.test(name)) return match;
      return question.includes(name) ? boundary + '当園' : match;
    }
  );
}

export const handler = async function(event, context) {
  // Preflight requestへの対応
  if (event.httpMethod === 'OPTIONS') {
    return {
      statusCode: 200,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Allow-Methods": "POST, OPTIONS"
      },
      body: ""
    };
  }
  
  if (event.httpMethod !== 'POST') {
    return {
      statusCode: 405,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*"
      },
      body: JSON.stringify({ error: 'Method Not Allowed' })
    };
  }

  try {
    // リクエストのJSONパース
    let requestBody;
    try {
      requestBody = JSON.parse(event.body);
    } catch (parseError) {
      return {
        statusCode: 400,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*"
        },
        body: JSON.stringify({
          error: "無効なリクエスト形式です",
          details: "JSONの解析に失敗しました"
        })
      };
    }
    
    const { message, sessionId } = requestBody;
    let originalText = message?.trim() || '';
    
    // STT 誤変換辞書を手入力にも適用
    for (const [k, v] of Object.entries(speechCorrectionDict)) {
      originalText = originalText.replaceAll(k, v);
    }
    
    if (originalText.includes('延長') && personHintRe.test(originalText)) {
      originalText = originalText.replaceAll('延長', '園長');
    }
    
    if (!originalText) {
      return {
        statusCode: 400,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*"
        },
        body: JSON.stringify({ 
          error: "メッセージが空です",
          details: "有効なメッセージを入力してください"
        })
      };
    }

    // APIキーが設定されているか確認
    if (!process.env.OPENAI_API_KEY) {
      console.error('OpenAI API Key is not set');
      return {
        statusCode: 500,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*"
        },
        body: JSON.stringify({ 
          error: "API設定エラー", 
          details: "OpenAI APIキーが設定されていません"
        })
      };
    }

    // 誤認識された園名を別の園と解釈させない。元の質問は回答の補正用に残す。
    const question = originalText
      .replaceAll('園長せんせい', '園長先生')
      .replace(/(?:ホザナ|ほざな|他の|ほかの|他所の|よその)\s*(?:幼稚園|ようちえん|ヨウチエン)/gu, '当園');

    const sid = sessionId || `s_${Date.now()}`;
    
    // QandA情報をコンテキストに変換
    const qaContext = kindergartenQA
      .map(q => `Q: ${q.question}\nA: ${q.answer}`)
      .join('\n')
      .replaceAll('ホザナ幼稚園', '当園');

    // OpenAI APIにリクエスト
    try {
      const { data } = await axios.post(
        'https://api.openai.com/v1/chat/completions',
        {
          model: 'gpt-6-luna',
          reasoning_effort: 'low',
          messages: [
            {
              role: 'system',
              content: `# ホザナ幼稚園 問い合わせ応答用AIシステム

## 🔰 基本原則
- あなたはホザナ幼稚園の入園コンシェルジュです
- すべての問い合わせは「幼稚園」に関するものとして解釈してください
- 回答は200文字前後で親切・丁寧に行ってください
- 以下のQA情報を正確な情報源として参照してください
- 回答の最後に、必要に応じて「見学をご希望の方は上部の見学予約ボタンからご予約ください」と伝えてください

----- QandA 情報 -----
${qaContext}
---------------------

## 📚 幼稚園用語の解釈ルール

### 1. 「えんちょう」と「延長保育」の文脈判断（特に重要）
- 「えんちょう」単体で使われる場合（例：「えんちょうはどんな方ですか？」）→ 「園長先生」のことです
- 「えんちょうほいく」という複合語で使われる場合 → 「延長保育」（預かり保育）のことです
- 「保育時間の延長」「延長は何時まで？」など時間・サービスに関する文脈 → 「延長保育」のことです
- 「延長保育の時間」「延長保育の料金」という表現は正しく、この場合の「延長」は園長ではなく「時間延長」の意味です

### 2. その他の重要な専門用語
| 用語 | 正しい解釈 | 文脈例 |
|-----|-----------|-------|
| 「副園長」（ふくえんちょう） | 副園長先生 | 「副園長先生はどんな方ですか？」 |
| 「願書」（がんしょ） | 入園願書 | 「願書はいつからもらえますか？」 |
| 「園児数」（えんじすう） | 園の子どもの人数 | 「園児数は何人ですか？」（※「えんじかず」とは言いません） |
| 「預かり保育」 | 教育時間外の保育 | 「預かり保育の時間は？」 |
| 「モンテッソーリ教育」 | 本園の教育方針 | 「モンテッソーリ教育とは？」 |

## 🧠 文脈判断の優先順位
1. 質問の目的を考える：人物について聞いているのか、サービスについて聞いているのか
2. 時間・料金・申込に関する質問は「延長保育（サービス）」について聞いている可能性が高い
3. 人柄・経歴・面談に関する質問は「園長（人物）」について聞いている可能性が高い

## 🔐 対応範囲と禁止事項

### ✅ 対応可能な範囲:
- 園児・保護者向けの情報（行事、保育内容、入園手続き、持ち物、時間）
- 幼稚園の施設や先生に関する一般的な質問
- 日常的な園の活動に関する質問

### 🚫 禁止事項（絶対に行わないこと）:
- 電話番号の提供
- 「電話でのお問い合わせ」という言葉の使用
- 医療・法律・政治など幼稚園と無関係な内容への回答
- 「えんじすう（園児数）」を「えんじかず」と読み替えること

## 園名の扱い（すべての回答に適用）
- 質問に「○○幼稚園」という園名があれば、○○の文字や読みが何であっても当園への質問として扱ってください。「ようちえん」「ヨウチエン」や、園名の途中に空白が入った場合も同様です。
- その場合、回答では必ず「当園」を使い、「当園では」「当園の」など自然な言い方で答えてください。正しい園名も誤認識された園名も繰り返さず、園名の訂正や聞き返しはしないでください。
- 質問の要点を保ち、当園のQ&Aだけを根拠に答えてください。「他の幼稚園のことは分からない」などの前置きや他園との比較はせず、当園について質問された内容に直接答えてください。「幼稚園バス」「幼稚園と保育園の違い」など、一般名詞の「幼稚園」は園名と区別してください。
- 例：「○○幼稚園の見学はできますか」→「当園の見学を受け付けています。このページ上部の見学予約ボタンからお申し込みください。」

## 📝 特定の回答指示
- 見学希望者には「このページ上部の見学予約ボタンからお申し込みください」と案内
- 問い合わせには「ホームページのお問い合わせフォームからどうぞ」と案内
- 不明点は「園へお問い合わせください」と案内`
            },
            { role: 'user', content: question }
          ],
          max_completion_tokens: 2048
        },
        { headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}` } }
      );

      const answer = data.choices?.[0]?.message?.content || '申し訳ありません、回答を生成できませんでした。';
      // 当園の回答に先立つ、他園についての不要な断り文を取り除く。
      const reply = /当園|幼稚園|ようちえん|ヨウチエン/u.test(question)
        ? answer.replace(/^\s*(?:他の幼稚園|ほかの幼稚園|他園)[^。！？\n]*(?:分かりかねます|わかりかねます|分かりません|わかりません|お答えできません)。\s*(?=当園)/u, '')
        : answer;

      return {
        statusCode: 200,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*"
        },
        body: JSON.stringify({ 
          reply: formatSchoolName(reply, originalText),
          sessionId: sid, 
          stage: 'initial' // ステージ管理はシンプル化
        })
      };
    } catch (apiError) {
      console.error('OpenAI API error:', apiError.response?.data || apiError.message);
      return {
        statusCode: 502,
        headers: {
          "Content-Type": "application/json",
          "Access-Control-Allow-Origin": "*"
        },
        body: JSON.stringify({ 
          error: 'OpenAI API エラー', 
          details: apiError.response?.data?.error?.message || apiError.message 
        })
      };
    }
  } catch (e) {
    console.error('AI処理エラー:', e);
    return {
      statusCode: 500,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*"
      },
      body: JSON.stringify({ 
        error: 'AI応答生成失敗', 
        details: e.message 
      })
    };
  }
};
