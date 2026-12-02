// Shopmonkey + Email Notification Backend
const express = require('express');
const cors = require('cors');
const nodemailer = require('nodemailer');
const app = express();

app.use(cors());
app.use(express.json());

const SHOPMONKEY_API_KEY = process.env.SHOPMONKEY_API_KEY;
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL;
const SMTP_USER = process.env.SMTP_USER;
const SMTP_PASS = process.env.SMTP_PASS;

if (!SHOPMONKEY_API_KEY) {
  console.error('ERROR: SHOPMONKEY_API_KEY is required');
  process.exit(1);
}

let transporter = null;
if (SMTP_USER && SMTP_PASS) {
  transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: SMTP_USER, pass: SMTP_PASS }
  });
}

app.get('/', (req, res) => {
  res.json({ status: 'ok', message: 'Booking server is running' });
});

app.post('/api/booking', async (req, res) => {
  const { service, name, phone, vehicle, notes, date, time, type } = req.body;

  if (!service || !name || !phone || !date || !time) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  // Safer date parsing
  let start;
  try {
    start = new Date(`${date} ${time}`);
    if (isNaN(start.getTime())) throw new Error('Invalid date');
  } catch (e) {
    return res.status(400).json({ error: 'Invalid date or time' });
  }
  const end = new Date(start.getTime() + 60 * 60 * 1000);

  const appointment = {
    name: `${service} - ${name}`,
    startDate: start.toISOString(),
    endDate: end.toISOString(),
    note: `Phone: ${phone}\nVehicle: ${vehicle || 'N/A'}\nType: ${type || 'Drop-off'}\nNotes: ${notes || 'None'}`,
    color: 'blue'
  };

  try {
    const smRes = await fetch('https://api.shopmonkey.cloud/v3/appointment', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${SHOPMONKEY_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(appointment)
    });

    const smData = await smRes.json();
    if (!smRes.ok) {
      console.error('Shopmonkey error:', JSON.stringify(smData));
      return res.status(500).json({ error: 'Failed to create appointment', details: smData });
    }

    // Email (optional, don't fail the request if email fails)
    if (transporter && NOTIFY_EMAIL) {
      try {
        await transporter.sendMail({
          from: SMTP_USER,
          to: NOTIFY_EMAIL,
          subject: `New Appointment: ${service} - ${name}`,
          text: `New online appointment:\n\nService: ${service}\nName: ${name}\nPhone: ${phone}\nVehicle: ${vehicle || 'N/A'}\nDate: ${date}\nTime: ${time}\nType: ${type || 'Drop-off'}\nNotes: ${notes || 'None'}\n\nShopmonkey ID: ${smData.data?.id || 'created'}`
        });
      } catch (emailErr) {
        console.error('Email failed (non-critical):', emailErr.message);
      }
    }

    res.json({ success: true, appointmentId: smData.data?.id });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Server error', message: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Booking server running on port ${PORT}`);
});
