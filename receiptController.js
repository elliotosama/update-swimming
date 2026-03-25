const db = require('../config/db');
const { getReceiptData } = require('../utils/db');
const { logActivity } = require('../Controllers/activitiesController');
const moment = require('moment-timezone');
const { generateClientPDF } = require('../Controllers/pdfController');
const path = require('path');
const fs = require('fs');

/* ===============================
   SESSION CALCULATION (8 sessions)
   2 sessions / week (3 - 4 days)
================================ */
function calculateLastSession(firstSessionDate, totalSessions = 8) {
  const cleanDate = moment.tz(firstSessionDate, 'YYYY-MM-DD', 'Africa/Cairo').startOf('day');
  let current = cleanDate.clone();
  let sessions = [current.clone()];

  for (let i = 1; i < totalSessions; i++) {
    const daysToAdd = i % 2 === 1 ? 3 : 4;
    current = current.clone().add(daysToAdd, 'days');
    sessions.push(current);
  }

  return {
    firstSession: sessions[0].format('YYYY-MM-DD'),
    lastSession: sessions[sessions.length - 1].format('YYYY-MM-DD'),
  };
}

/* ===============================
   HELPER — get createdAt / lastEdit
   Rolls back to previous day for
   non-customerService users between
   12:00 AM and 3:00 AM Cairo time
================================ */
function getStampedDate(role) {
  const currentMoment = moment().tz('Africa/Cairo');
  const currentHour = currentMoment.hour();

  if (role === 'customerService') {
    return currentMoment.format('YYYY-MM-DD HH:mm:ss');
  }

  return currentMoment.clone()
    .subtract(currentHour >= 0 && currentHour < 3 ? 1 : 0, 'days')
    .startOf('day')
    .format('YYYY-MM-DD HH:mm:ss');
}

/* ===============================
   UPDATE RECEIPT DETAILS
================================ */
const updateReceiptDetails = async (req, res) => {
  const {
    receiptId,
    client_name,
    client_id,
    phone,
    age,
    coach,
    first_session,
    renewal_date,
    paid_amount,
    remaining_balance,
    payment_method,
    branch,
    received_from,
    subscription_fee,
    exerciseTime,
    clientLevel,
    renew_type
  } = req.body;

  try {
    const existingReceipt = await getReceiptData(receiptId);

    const receiptFieldsToUpdate = {};
    const updatedFields = [];

    const parseDate = (date) =>
      moment(date, ['DD/MM/YYYY', 'YYYY-MM-DD']).format('YYYY-MM-DD');

    /* ===== SESSION LOGIC ===== */
    if (first_session) {
      const formattedFirstSession = parseDate(first_session);
      const { firstSession, lastSession } = calculateLastSession(formattedFirstSession);

      receiptFieldsToUpdate.first_session = firstSession;
      receiptFieldsToUpdate.last_session = lastSession;

      updatedFields.push(`الحصة الأولى: ${firstSession}`);
      updatedFields.push(`الحصة الأخيرة: ${lastSession}`);
    }

    /* ===== NORMAL FIELDS ===== */
    if (client_name && client_name !== existingReceipt.client_name)
      receiptFieldsToUpdate.client_name = client_name;

    if (client_id && client_id !== existingReceipt.client_id)
      receiptFieldsToUpdate.client_id = client_id;

    if (phone && phone !== existingReceipt.phone)
      receiptFieldsToUpdate.phone = phone;

    if (age && age !== existingReceipt.age)
      receiptFieldsToUpdate.age = age;

    if (branch && branch !== existingReceipt.branch)
      receiptFieldsToUpdate.branch = branch;

    if (coach && coach !== existingReceipt.coach)
      receiptFieldsToUpdate.coach = coach;

    if (renewal_date)
      receiptFieldsToUpdate.renewal_date = parseDate(renewal_date);

    if (received_from)
      receiptFieldsToUpdate.received_from = received_from;

    if (exerciseTime)
      receiptFieldsToUpdate.exerciseTime = exerciseTime;

    if (clientLevel)
      receiptFieldsToUpdate.clientLevel = clientLevel;

    if (renew_type)
      receiptFieldsToUpdate.renew_type = renew_type;

    /* ===== PAYMENTS ===== */
    if (paid_amount !== undefined || subscription_fee !== undefined) {
      const paid = paid_amount !== undefined
        ? parseFloat(paid_amount)
        : parseFloat(existingReceipt.paid_amount);

      const fee = subscription_fee !== undefined
        ? parseFloat(subscription_fee)
        : parseFloat(existingReceipt.subscription_fee);

      const remaining = fee - paid;

      receiptFieldsToUpdate.paid_amount = paid;
      receiptFieldsToUpdate.subscription_fee = fee;
      receiptFieldsToUpdate.remaining_balance = remaining;
      receiptFieldsToUpdate.status = remaining === 0 ? 'completed' : 'not_completed';
    }

    receiptFieldsToUpdate.last_edit = getStampedDate(req.session.user.role);

    const setClause = Object.keys(receiptFieldsToUpdate)
      .map(k => `${k} = ?`)
      .join(', ');

    const values = [...Object.values(receiptFieldsToUpdate), receiptId];

    const query = `
      UPDATE receipts
      SET ${setClause}
      WHERE id = ?
    `;

    db.query(query, values, (err) => {
      if (err) {
        console.error(err);
        return res.status(500).json({ status: 'error' });
      }

      res.json({
        status: 'success',
        message: 'تم تحديث الإيصال بنجاح',
        receiptId
      });
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ status: 'error', message: err.message });
  }
};

/* ===============================
   UPDATE RECEIPT (PAYMENT)
================================ */
const updateReceipt = async (req, res) => {
  const {
    receiptId,
    firstSession,
    paidAmount,
    paymentMethod,
    coach,
    branch,
    clientLevel
  } = req.body;

  try {
    const existingReceipt = await getReceiptData(receiptId);

    let first_session = existingReceipt.first_session;
    let last_session = existingReceipt.last_session;

    if (firstSession) {
      const calc = calculateLastSession(firstSession);
      first_session = calc.firstSession;
      last_session = calc.lastSession;
    }

    const newPaid = parseFloat(existingReceipt.paid_amount) + parseFloat(paidAmount);
    const remaining = existingReceipt.subscription_fee - newPaid;
    const status = remaining === 0 ? 'completed' : 'not_completed';

    const query = `
      UPDATE receipts SET
        first_session = ?,
        last_session = ?,
        paid_amount = ?,
        remaining_balance = ?,
        status = ?,
        payment_method = ?,
        coach = ?,
        branch = ?,
        clientLevel = ?,
        last_edit = ?
      WHERE id = ?
    `;

    const values = [
      first_session,
      last_session,
      newPaid,
      remaining,
      status,
      paymentMethod,
      coach,
      branch,
      clientLevel,
      getStampedDate(req.session.user.role),
      receiptId
    ];

    db.query(query, values, async (err) => {
      if (err) {
        console.error(err);
        return res.status(500).json({ status: 'error' });
      }

      res.json({
        status: 'success',
        message: 'تم الدفع بنجاح',
        receiptId
      });
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ status: 'error', message: err.message });
  }
};

module.exports = {
  updateReceiptDetails,
  updateReceipt
};