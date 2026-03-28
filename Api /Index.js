const express = require('express');
const admin = require('firebase-admin');
const crypto = require('crypto');
const axios = require('axios');
const { v4: uuidv4 } = require('uuid');

// --------------------------------------------------
// INITIALIZATION & CONFIG
// --------------------------------------------------
const app = express();
app.use(express.json());

// Initialize Firebase Admin (Environment variables required in production)
if (!admin.apps.length) {
    admin.initializeApp({
        credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
    });
}

const db = admin.firestore();

// Cashfree Config
const CF_CONFIG = {
    appId: process.env.CASHFREE_APP_ID,
    secretKey: process.env.CASHFREE_SECRET_KEY,
    baseUrl: process.env.NODE_ENV === 'production' 
        ? 'https://api.cashfree.com/pg' 
        : 'https://sandbox.cashfree.com/pg',
    version: '2022-09-01'
};

// --------------------------------------------------
// MIDDLEWARE
// --------------------------------------------------
const authenticate = async (req, res, next) => {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).send({ error: 'Unauthorized' });
    }
    const idToken = authHeader.split('Bearer ')[1];
    try {
        const decodedToken = await admin.auth().verifyIdToken(idToken);
        req.uid = decodedToken.uid;
        next();
    } catch (error) {
        res.status(401).send({ error: 'Invalid Token' });
    }
};

// --------------------------------------------------
// AUTH ENDPOINTS
// --------------------------------------------------
app.post('/auth/signup', authenticate, async (req, res) => {
    const { username, email, referralCode } = req.body;
    const userRef = db.collection('users').doc(req.uid);

    try {
        await db.runTransaction(async (t) => {
            const userDoc = await t.get(userRef);
            if (userDoc.exists) return;

            const newReferralCode = username.substring(0, 4).toUpperCase() + Math.floor(1000 + Math.random() * 9000);
            
            t.set(userRef, {
                uid: req.uid,
                username,
                email,
                wallet: 0,
                totalXP: 0,
                joinedMatches: [],
                referralCode: newReferralCode,
                referredBy: referralCode || null,
                matchesPlayed: 0,
                totalKills: 0,
                dailyStreak: 0,
                lastDailyClaim: 0,
                isVIP: false,
                createdAt: admin.firestore.FieldValue.serverTimestamp()
            });
        });
        res.status(200).send({ success: true });
    } catch (e) {
        res.status(500).send({ error: e.message });
    }
});

// --------------------------------------------------
// MATCH ENDPOINTS
// --------------------------------------------------
app.post('/match/join', authenticate, async (req, res) => {
    const { matchId, gameUids } = req.body;
    if (!Array.isArray(gameUids) || gameUids.length === 0) return res.status(400).send({ error: 'Invalid Game UIDs' });

    const matchRef = db.collection('matches').doc(matchId);
    const userRef = db.collection('users').doc(req.uid);
    const teamRef = matchRef.collection('teams').doc(req.uid);

    try {
        const result = await db.runTransaction(async (t) => {
            const matchSnap = await t.get(matchRef);
            const userSnap = await t.get(userRef);

            if (!matchSnap.exists) throw new Error('Match not found');
            const match = matchSnap.data();
            const user = userSnap.data();

            if (match.status !== 'upcoming') throw new Error('Match is no longer open');
            if (match.joinedCount + gameUids.length > match.maxPlayers) throw new Error('Match full');
            if (user.wallet < match.entryFee) throw new Error('Insufficient wallet balance');
            if (user.joinedMatches?.includes(matchId)) throw new Error('Already joined');

            // Check for duplicate Game UIDs in this match
            const existingTeams = await t.get(matchRef.collection('teams').where('gameUids', 'array-contains-any', gameUids));
            if (!existingTeams.empty) throw new Error('One or more Game UIDs already registered in this match');

            // Deduct Fee & Create Team
            t.update(userRef, { 
                wallet: admin.firestore.FieldValue.increment(-match.entryFee),
                joinedMatches: admin.firestore.FieldValue.arrayUnion(matchId)
            });

            t.update(matchRef, { joinedCount: admin.firestore.FieldValue.increment(gameUids.length) });

            t.set(teamRef, {
                ownerUid: req.uid,
                ownerUsername: user.username,
                gameUids: gameUids,
                joinedAt: Date.now()
            });

            const transRef = db.collection('transactions').doc();
            t.set(transRef, {
                userId: req.uid,
                type: 'match_join',
                amount: match.entryFee,
                status: 'SUCCESS',
                matchId: matchId,
                timestamp: Date.now()
            });

            return { success: true };
        });
        res.status(200).send(result);
    } catch (e) {
        res.status(400).send({ error: e.message });
    }
});

// --------------------------------------------------
// REWARDS & WALLET
// --------------------------------------------------
app.post('/rewards/daily', authenticate, async (req, res) => {
    const userRef = db.collection('users').doc(req.uid);
    const now = Date.now();
    const oneDay = 24 * 60 * 60 * 1000;

    try {
        await db.runTransaction(async (t) => {
            const userSnap = await t.get(userRef);
            const user = userSnap.data();

            if (now - (user.lastDailyClaim || 0) < oneDay) throw new Error('Already claimed today');

            const reward = 5; // Example reward amount
            t.update(userRef, {
                wallet: admin.firestore.FieldValue.increment(reward),
                dailyStreak: admin.firestore.FieldValue.increment(1),
                lastDailyClaim: now
            });

            const transRef = db.collection('transactions').doc();
            t.set(transRef, {
                userId: req.uid,
                type: 'daily_reward',
                amount: reward,
                status: 'SUCCESS',
                timestamp: now
            });
        });
        res.status(200).send({ success: true });
    } catch (e) {
        res.status(400).send({ error: e.message });
    }
});

app.post('/wallet/createOrder', authenticate, async (req, res) => {
    const { amount } = req.body;
    if (amount < 1) return res.status(400).send({ error: 'Invalid amount' });

    const orderId = `order_${uuidv4()}`;

    try {
        const response = await axios.post(`${CF_CONFIG.baseUrl}/orders`, {
            order_id: orderId,
            order_amount: amount,
            order_currency: "INR",
            customer_details: {
                customer_id: req.uid,
                customer_email: "user@example.com", // Fetch from Firebase if needed
                customer_phone: "9999999999"
            }
        }, {
            headers: {
                'x-api-version': CF_CONFIG.version,
                'x-client-id': CF_CONFIG.appId,
                'x-client-secret': CF_CONFIG.secretKey
            }
        });

        await db.collection('transactions').doc(orderId).set({
            userId: req.uid,
            type: 'deposit',
            amount: amount,
            status: 'PENDING',
            orderId: orderId,
            timestamp: Date.now()
        });

        res.status(200).send({ paymentSessionId: response.data.payment_session_id, orderId });
    } catch (e) {
        res.status(500).send({ error: e.message });
    }
});

app.post('/webhook/cashfree', async (req, res) => {
    const signature = req.headers['x-webhook-signature'];
    const rawBody = JSON.stringify(req.body);

    // Signature Verification Logic (Simplified for index.js brevity, use Cashfree SDK in production)
    // const isAuthentic = verifyCashfreeSignature(signature, rawBody, CF_CONFIG.secretKey); 
    
    const { data } = req.body;
    const orderId = data.order.order_id;
    const paymentStatus = data.payment.payment_status;

    const transRef = db.collection('transactions').doc(orderId);

    try {
        await db.runTransaction(async (t) => {
            const transSnap = await t.get(transRef);
            if (!transSnap.exists) return;
            const transaction = transSnap.data();
            if (transaction.status !== 'PENDING') return; // Idempotency check

            if (paymentStatus === 'SUCCESS') {
                t.update(transRef, { status: 'SUCCESS' });
                t.update(db.collection('users').doc(transaction.userId), {
                    wallet: admin.firestore.FieldValue.increment(transaction.amount)
                });
            } else {
                t.update(transRef, { status: 'FAILED' });
            }
        });
        res.status(200).send('OK');
    } catch (e) {
        res.status(500).send('Error');
    }
});

app.post('/wallet/withdraw', authenticate, async (req, res) => {
    const { amount, upiId } = req.body;
    const userRef = db.collection('users').doc(req.uid);

    try {
        await db.runTransaction(async (t) => {
            const userSnap = await t.get(userRef);
            const user = userSnap.data();

            if (user.wallet < amount) throw new Error('Insufficient balance');

            t.update(userRef, { wallet: admin.firestore.FieldValue.increment(-amount) });

            const transRef = db.collection('transactions').doc();
            t.set(transRef, {
                userId: req.uid,
                type: 'withdraw',
                amount: amount,
                upiId: upiId,
                status: 'PENDING',
                timestamp: Date.now()
            });
        });
        res.status(200).send({ success: true });
    } catch (e) {
        res.status(400).send({ error: e.message });
    }
});

// --------------------------------------------------
// ADMIN DISTRIBUTION
// --------------------------------------------------
app.post('/admin/match/distribute', authenticate, async (req, res) => {
    // Note: Use Custom Claims to verify Admin in production
    const { matchId, gameUid, rank, kills } = req.body;
    const matchRef = db.collection('matches').doc(matchId);

    try {
        const matchSnap = await matchRef.get();
        const match = matchSnap.data();

        // Resolve Team by Game UID
        const teamQuery = await matchRef.collection('teams').where('gameUids', 'array-contains', gameUid).limit(1).get();
        if (teamQuery.empty) return res.status(404).send({ error: 'Team not found for this Game UID' });

        const teamDoc = teamQuery.docs[0];
        const teamData = teamDoc.data();
        const ownerUid = teamData.ownerUid;

        const prizeKey = `dist_${matchId}_${ownerUid}`;
        const distributionRef = db.collection('payouts').doc(prizeKey);

        await db.runTransaction(async (t) => {
            const distSnap = await t.get(distributionRef);
            if (distSnap.exists) throw new Error('Prize already distributed for this user in this match');

            const rankPrize = match.rankPrizes[rank.toString()] || 0;
            const killPrize = kills * (match.perKillRate || 0);
            const totalPrize = rankPrize + killPrize;
            const xpGained = (kills * 10) + (rank === 1 ? 100 : 20);

            t.update(db.collection('users').doc(ownerUid), {
                wallet: admin.firestore.FieldValue.increment(totalPrize),
                totalXP: admin.firestore.FieldValue.increment(xpGained),
                totalKills: admin.firestore.FieldValue.increment(kills),
                matchesPlayed: admin.firestore.FieldValue.increment(1)
            });

            t.set(distributionRef, {
                matchId,
                userId: ownerUid,
                amount: totalPrize,
                timestamp: Date.now()
            });

            const transRef = db.collection('transactions').doc();
            t.set(transRef, {
                userId: ownerUid,
                type: 'match_prize',
                amount: totalPrize,
                status: 'SUCCESS',
                matchId: matchId,
                timestamp: Date.now()
            });
        });

        res.status(200).send({ success: true });
    } catch (e) {
        res.status(400).send({ error: e.message });
    }
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
                                              
