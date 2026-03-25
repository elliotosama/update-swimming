const db = require('../config/db');
const {
  PDFDocument,
  rgb
} = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');
const fs = require('fs');
const path = require('path');
const {
  logActivity
} = require('../Controllers/activitiesController');
const moment = require('moment-timezone');
const {
  generateClientPDF
} = require('../Controllers/pdfController');

const getUserDetails = (username, callback) => {
  db.getConnection((err, connection) => {
    if (err) {
      return callback(err);
    }

    const userQuery = `SELECT id, branch, role FROM users WHERE username = ?`;
    connection.query(userQuery, [username], (err, results) => {
      connection.release();
      if (err) {
        return callback(err);
      }
      if (results.length === 0) {
        return callback(new Error('User not found'));
      }
      callback(null, results[0]);
    });
  });
};


const addClient = async (req, res) => {
  let {
    name,
    phone,
    age,
    coach,
    paidAmount,
    subscriptionFee,
    firstSession,
    lastSession,
    renewalDate,
    paymentMethod,
    exerciseTime,
    notes,
    branch: branchFromPayload,
    clientLevel
  } = req.body;

  let attachments = [];
  if (paymentMethod !== 'cash' && req.files && req.files.length > 0) {
    attachments = req.files.map(file => file.path);
  }

  const attachmentJson = JSON.stringify(attachments);

  const isFullyPaid = parseFloat(paidAmount) >= parseFloat(subscriptionFee);
  const remainingBalance = parseFloat(subscriptionFee) - parseFloat(paidAmount);

  getUserDetails(req.session.user.username, (err, userDetails) => {
    if (err) {
      console.error('Error fetching user details:', err.message);
      return res.status(500).json({
        status: 'error',
        message: err.message
      });
    }

    const { id: creatorId } = userDetails;
    const branch = branchFromPayload || userDetails.branch;

    const currentMoment = moment().tz('Africa/Cairo');
    const currentHour = currentMoment.hour();
    let createdAt;

    if (userDetails.role === 'customerService') {
      createdAt = currentMoment.format('YYYY-MM-DD HH:mm:ss');
    } else {
      createdAt = currentMoment.clone()
        .subtract(currentHour >= 0 && currentHour < 3 ? 1 : 0, 'days')
        .startOf('day')
        .format('YYYY-MM-DD HH:mm:ss');
    }

    const yymm = moment().tz('Africa/Cairo').format('YYMM');

    db.getConnection((err, connection) => {
      if (err) {
        console.error('Error getting database connection:', err.message);
        return res.status(500).json({
          status: 'error',
          message: err.message
        });
      }

      connection.query(`SELECT * FROM clients WHERE phone = ?`, [phone], (err, results) => {
        if (err) {
          console.error('Error checking client phone number:', err.message);
          connection.release();
          return res.status(500).json({
            status: 'error',
            message: err.message
          });
        }

        if (results.length > 0) {
          connection.release();
          return res.status(400).json({
            status: 'error',
            message: 'العميل برقم الهاتف هذا موجود بالفعل.'
          });
        }

        connection.query(`SELECT MAX(id) AS max_id FROM receipts WHERE id LIKE ?`, [`${yymm}%`], (err, results) => {
          if (err) {
            console.error('Error fetching max receipt ID:', err.message);
            connection.release();
            return res.status(500).json({
              status: 'error',
              message: err.message
            });
          }

          let newId = results[0].max_id
            ? `${yymm}${(parseInt(results[0].max_id.toString().slice(4)) + 1).toString().padStart(4, '0')}`
            : `${yymm}0001`;

          connection.query(
            `INSERT INTO clients (name, phone, age, created_by, coach, branch, created_at, clientLevel) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [name, phone, age, req.session.user.username, coach, branch, createdAt, clientLevel],
            async (err, results) => {
              if (err) {
                console.error('Error inserting client:', err.message);
                connection.release();
                return res.status(500).json({
                  status: 'error',
                  message: err.message
                });
              }

              const clientId = results.insertId;
              const status = isFullyPaid ? 'completed' : 'not_completed';

              const receiptQuery = `INSERT INTO receipts (id, client_id, client_name, phone, branch, creator_username, creator_id, coach, first_session, last_session, renewal_date, payment_method, paid_amount, subscription_fee, remaining_balance, status, created_at, exerciseTime, attachment, notes, type, age, renew_type, creator_role, last_edit, clientLevel) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

              connection.query(
                receiptQuery,
                [newId, clientId, name, phone, branch, req.session.user.username, creatorId, coach, firstSession, lastSession, renewalDate, paymentMethod, paidAmount, subscriptionFee, remainingBalance, status, createdAt, exerciseTime, attachmentJson, notes, 'fresh', age, null, userDetails.role, createdAt, clientLevel],
                async (err, results) => {
                  connection.release();
                  if (err) {
                    console.error('Error inserting receipt:', err.message);
                    return res.status(500).json({
                      status: 'error',
                      message: err.message
                    });
                  }

                  const receiptId = results.insertId;
                  logActivity(creatorId, req.session.user.username, name, 'إضافة عميل', `تم اضافة عميل ${name} رقم العضوية ${clientId}, المدفوع ${paidAmount}, المتبقي ${remainingBalance}`, receiptId);

                  try {
                    const pdfBytes = await generateClientPDF(receiptId);
                    const clientNameSlug = name.replace(/\s+/g, '_').toLowerCase();
                    const timestamp = moment().format('YYYY_MM_DD');
                    const pdfFilePath = path.join(__dirname, '..', 'pdfs', `${clientNameSlug}_${timestamp}.pdf`);
                    const pdfLink = `${req.protocol}s://${req.get('host')}/pdfs/${clientNameSlug}_${timestamp}`;
                    fs.writeFileSync(pdfFilePath, pdfBytes);

                    res.json({
                      status: 'success',
                      message: 'Client added successfully!',
                      userId: clientId,
                      receiptId: newId,
                      pdfLink: pdfLink
                    });
                  } catch (pdfError) {
                    console.error('Error generating PDF:', pdfError.message);
                    res.status(500).json({
                      status: 'error',
                      message: 'Client added but error generating PDF'
                    });
                  }
                }
              );
            }
          );
        });
      });
    });
  });
};


const renewClient = async (req, res) => {
  let {
    clientId,
    name,
    phone,
    age,
    coach,
    paidAmount,
    subscriptionFee,
    firstSession,
    lastSession,
    renewalDate,
    paymentMethod,
    exerciseTime,
    notes,
    renewType,
    branch: branchFromPayload,
    clientLevel
  } = req.body;

  let attachments = [];
  if (paymentMethod !== 'cash' && req.files && req.files.length > 0) {
    attachments = req.files.map(file => file.path);
  }

  const attachmentJson = JSON.stringify(attachments);

  const isFullyPaid = parseFloat(paidAmount) >= parseFloat(subscriptionFee);
  const remainingBalance = parseFloat(subscriptionFee) - parseFloat(paidAmount);

  getUserDetails(req.session.user.username, (err, userDetails) => {
    if (err) {
      console.error('Error fetching user details:', err.message);
      return res.status(500).json({
        status: 'error',
        message: err.message
      });
    }

    const { id: creatorId, role: creatorRole } = userDetails;
    const branch = branchFromPayload || userDetails.branch;

    if (isFullyPaid && creatorRole === 'customerService') {
      coach = 'لم يحدد';
    }

    const currentMoment = moment().tz('Africa/Cairo');
    const currentHour = currentMoment.hour();
    let createdAt;

    if (userDetails.role === 'customerService') {
      createdAt = currentMoment.format('YYYY-MM-DD HH:mm:ss');
    } else {
      createdAt = currentMoment.clone()
        .subtract(currentHour >= 0 && currentHour < 3 ? 1 : 0, 'days')
        .startOf('day')
        .format('YYYY-MM-DD HH:mm:ss');
    }

    const yymm = moment().tz('Africa/Cairo').format('YYMM');

    db.getConnection((err, connection) => {
      if (err) {
        console.error('Error getting database connection:', err.message);
        return res.status(500).json({
          status: 'error',
          message: err.message
        });
      }

      const checkClientQuery = `SELECT id FROM clients WHERE id = ?`;
      connection.query(checkClientQuery, [clientId], (err, results) => {
        if (err) {
          console.error('Error checking client ID:', err.message);
          connection.release();
          return res.status(500).json({
            status: 'error',
            message: err.message
          });
        }

        if (results.length === 0) {
          connection.release();
          return res.status(400).json({
            status: 'error',
            message: 'لا يمكنك اضافة عميل ليس مسجل'
          });
        }

        const checkReceiptsQuery = `SELECT renewal_date FROM receipts WHERE client_id = ? AND phone = ?`;
        connection.query(checkReceiptsQuery, [clientId, phone], (err, receipts) => {
          if (err) {
            console.error('Error fetching receipts:', err.message);
            connection.release();
            return res.status(500).json({
              status: 'error',
              message: err.message
            });
          }

          if (clientLevel) {
            const updateClientLevelQuery = `UPDATE clients SET clientLevel = ? WHERE id = ?`;
            connection.query(updateClientLevelQuery, [clientLevel, clientId], (err) => {
              if (err) {
                console.error('Error updating client level:', err.message);
                connection.release();
                return res.status(500).json({
                  status: 'error',
                  message: err.message
                });
              }
            });
          }

          const getMaxIdQuery = `SELECT MAX(id) AS max_id FROM receipts WHERE id LIKE ?`;
          connection.query(getMaxIdQuery, [`${yymm}%`], (err, results) => {
            if (err) {
              console.error('Error fetching max receipt ID:', err.message);
              connection.release();
              return res.status(500).json({
                status: 'error',
                message: err.message
              });
            }

            let newId;
            if (results[0].max_id) {
              const latestId = parseInt(results[0].max_id.toString().slice(4)) + 1;
              newId = `${yymm}${latestId.toString().padStart(4, '0')}`;
            } else {
              newId = `${yymm}0001`;
            }

            const status = isFullyPaid ? 'completed' : 'not_completed';

            const receiptQuery = `INSERT INTO receipts (id, client_id, client_name, phone, branch, creator_username, creator_id, creator_role, coach, first_session, last_session, renewal_date, payment_method, paid_amount, subscription_fee, remaining_balance, status, created_at, exerciseTime, attachment, notes, type, age, renew_type, clientLevel) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

            connection.query(
              receiptQuery,
              [newId, clientId, name, phone, branch, req.session.user.username, creatorId, creatorRole, coach, firstSession, lastSession, renewalDate, paymentMethod, paidAmount, subscriptionFee, remainingBalance, status, createdAt, exerciseTime, attachmentJson, notes, 'renew', age, renewType, clientLevel],
              async (err, results) => {
                connection.release();
                if (err) {
                  console.error('Error inserting receipt:', err.message);
                  return res.status(500).json({
                    status: 'error',
                    message: err.message
                  });
                }

                const receiptId = results.insertId;
                logActivity(creatorId, req.session.user.username, name, 'تجديد عميل', `تم تجديد عميل ${name} رقم العضوية ${clientId}, المدفوع ${paidAmount}, المتبقي ${remainingBalance}`, receiptId);

                try {
                  const pdfBytes = await generateClientPDF(receiptId);
                  const clientNameSlug = name.replace(/\s+/g, '_').toLowerCase();
                  const timestamp = moment().format('YYYY_MM_DD');
                  const pdfFilePath = path.join(__dirname, '..', 'pdfs', `${clientNameSlug}_${timestamp}.pdf`);
                  const pdfLink = `${req.protocol}s://${req.get('host')}/pdfs/${clientNameSlug}_${timestamp}`;

                  fs.writeFileSync(pdfFilePath, pdfBytes);
                  res.json({
                    status: 'success',
                    message: 'Client renewed successfully!',
                    userId: clientId,
                    receiptId: newId,
                    pdfLink: pdfLink
                  });
                } catch (pdfError) {
                  console.error('Error generating PDF:', pdfError.message);
                  res.status(500).json({
                    status: 'error',
                    message: 'Client renewed but error generating PDF'
                  });
                }
              }
            );
          });
        });
      });
    });
  });
};


const getClientPhone = (req, res) => {
  const clientPhone = req.params.clientPhone;

  const clientQuery = `SELECT * FROM clients WHERE phone = ?`;
  db.getConnection((err, connection) => {
    if (err) {
      console.error('Error getting database connection:', err.message);
      return res.status(500).json({
        status: 'error',
        message: err.message
      });
    }

    connection.query(clientQuery, [clientPhone], (err, results) => {
      connection.release();
      if (err) {
        console.error('Error fetching client data:', err.message);
        return res.status(500).json({
          status: 'error',
          message: err.message
        });
      }

      if (results.length === 0) {
        return res.status(404).json({
          status: 'error',
          message: 'Client not found'
        });
      }

      res.json({
        status: 'success',
        client: results[0]
      });
    });
  });
};


const getClientData = (req, res) => {
  const clientId = req.params.clientId;

  const clientQuery = `SELECT * FROM clients WHERE id = ?`;
  db.getConnection((err, connection) => {
    if (err) {
      console.error('Error getting database connection:', err.message);
      return res.status(500).json({
        status: 'error',
        message: err.message
      });
    }

    connection.query(clientQuery, [clientId], (err, results) => {
      connection.release();
      if (err) {
        console.error('Error fetching client data:', err.message);
        return res.status(500).json({
          status: 'error',
          message: err.message
        });
      }

      if (results.length === 0) {
        return res.status(404).json({
          status: 'error',
          message: 'Client not found'
        });
      }

      res.json({
        status: 'success',
        client: results[0]
      });
    });
  });
};


const updateClient = (req, res) => {
  const clientId = req.params.clientId;
  const { name, phone, age, coach, notes } = req.body;

  const fieldsToUpdate = {};
  if (name) fieldsToUpdate.name = name;
  if (phone) fieldsToUpdate.phone = phone;
  if (age) fieldsToUpdate.age = age;
  if (coach) fieldsToUpdate.coach = coach;
  if (notes) fieldsToUpdate.notes = notes;

  const setClause = Object.keys(fieldsToUpdate).map(key => `${key} = ?`).join(', ');
  const values = [...Object.values(fieldsToUpdate), clientId];

  const updateQuery = `UPDATE clients SET ${setClause} WHERE id = ?`;

  db.getConnection((err, connection) => {
    if (err) {
      console.error('Error getting database connection:', err.message);
      return res.status(500).json({
        status: 'error',
        message: err.message
      });
    }

    connection.query(updateQuery, values, (err, results) => {
      connection.release();
      if (err) {
        console.error('Error updating client:', err.message);
        return res.status(500).json({
          status: 'error',
          message: err.message
        });
      }

      if (results.affectedRows === 0) {
        return res.status(404).json({
          status: 'error',
          message: 'Client not found'
        });
      }

      res.json({
        status: 'success',
        message: 'Client updated successfully!'
      });
    });
  });
};


const deleteClient = (req, res) => {
  const clientId = req.params.id;

  const deleteClientQuery = 'DELETE FROM clients WHERE id = ?';

  db.getConnection((err, connection) => {
    if (err) {
      console.error('Error getting database connection:', err.message);
      return res.status(500).json({
        status: 'error',
        message: err.message
      });
    }

    connection.query(deleteClientQuery, [clientId], (err, results) => {
      connection.release();
      if (err) {
        console.error('Error deleting client:', err.message);
        return res.status(500).json({
          status: 'error',
          message: err.message
        });
      }

      if (results.affectedRows === 0) {
        return res.status(404).json({
          status: 'error',
          message: 'Client not found'
        });
      }

      res.json({
        status: 'success',
        message: 'Client deleted successfully!'
      });
    });
  });
};


const addClientInfo = (req, res) => {
  const { name, phone, age } = req.body;

  getUserDetails(req.session.user.username, (err, userDetails) => {
    if (err) {
      console.error('Error fetching user details:', err.message);
      return res.status(500).json({
        status: 'error',
        message: err.message
      });
    }

    const { id: creatorId, branch } = userDetails;
    const createdAt = moment().tz('Africa/Cairo').format('YYYY-MM-DD HH:mm:ss');

    const checkClientQuery = `SELECT * FROM clients WHERE phone = ?`;
    db.getConnection((err, connection) => {
      if (err) {
        console.error('Error getting database connection:', err.message);
        return res.status(500).json({
          status: 'error',
          message: err.message
        });
      }

      connection.query(checkClientQuery, [phone, name], (err, results) => {
        if (err) {
          console.error('Error checking client phone number or name:', err.message);
          connection.release();
          return res.status(500).json({
            status: 'error',
            message: err.message
          });
        }

        if (results.length > 0) {
          connection.release();
          return res.status(400).json({
            status: 'error',
            message: 'العميل بهذا الرقم الهاتفي موجود بالفعل.'
          });
        }

        const clientQuery = `INSERT INTO clients (name, phone, age, created_by, branch, created_at) VALUES (?, ?, ?, ?, ?, ?)`;
        connection.query(clientQuery, [name, phone, age, req.session.user.username, branch, createdAt], (err, results) => {
          connection.release();
          if (err) {
            console.error('Error inserting client:', err.message);
            return res.status(500).json({
              status: 'error',
              message: err.message
            });
          }

          const clientId = results.insertId;
          logActivity(creatorId, req.session.user.username, name, 'إضافة عميل', `تم اضافة عميل ${name} رقم العضوية ${clientId}`, clientId);

          res.json({
            status: 'success',
            message: 'Client added successfully!',
            userId: clientId
          });
        });
      });
    });
  });
};


const fetchClients = (req, res) => {
  const clientQuery = `SELECT id, name, age, phone FROM clients`;

  db.getConnection((err, connection) => {
    if (err) {
      console.error('Error getting database connection:', err.message);
      return res.status(500).json({
        status: 'error',
        message: err.message
      });
    }

    connection.query(clientQuery, (err, results) => {
      connection.release();
      if (err) {
        console.error('Error fetching clients:', err.message);
        return res.status(500).json({
          status: 'error',
          message: err.message
        });
      }

      res.json({
        status: 'success',
        clients: results
      });
    });
  });
};


const updateClientInfo = (req, res) => {
  const { clientId, name, age, phone } = req.body;

  if (!clientId || !name || !age || !phone) {
    return res.status(400).json({
      status: 'error',
      message: 'معرف العميل، الاسم، العمر، ورقم الهاتف مطلوبة'
    });
  }

  const updateQuery = `UPDATE clients SET name = ?, age = ?, phone = ? WHERE id = ?`;

  db.getConnection((err, connection) => {
    if (err) {
      console.error('Error getting database connection:', err.message);
      return res.status(500).json({
        status: 'error',
        message: 'خطأ في الخادم'
      });
    }

    connection.query(updateQuery, [name, age, phone, clientId], (err, results) => {
      connection.release();
      if (err) {
        console.error('Error updating client:', err.message);
        return res.status(500).json({
          status: 'error',
          message: 'خطأ في تحديث معلومات العميل'
        });
      }

      if (results.affectedRows === 0) {
        return res.status(404).json({
          status: 'error',
          message: 'لم يتم العثور على العميل'
        });
      }

      res.json({
        status: 'success',
        message: 'تم تحديث معلومات العميل بنجاح'
      });
    });
  });
};


module.exports = {
  addClient,
  renewClient,
  getClientData,
  getClientPhone,
  updateClient,
  deleteClient,
  getUserDetails,
  addClientInfo,
  fetchClients,
  updateClientInfo
};