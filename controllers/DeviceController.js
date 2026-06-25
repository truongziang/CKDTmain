// controllers/DeviceController.js
const pool = require('../config/pool');
const crypto = require('crypto');

// Realtime socket (Socket.IO) will be injected via setRealtime
let realtime = null;
let pendingDeviceClaims = null;
exports.setRealtime = (io) => { realtime = io; };
exports.setPendingDeviceClaims = (claims) => { pendingDeviceClaims = claims; };

// Rule-based Inference Engine for Urticaria
function classifyHumidity(humid) {
  if (humid <= 20) return 'Rất khô';
  if (humid <= 40) return 'Khô';
  if (humid <= 60) return 'Bình thường';
  if (humid <= 80) return 'Ẩm';
  return 'Rất ẩm';
}

function diagnose(temp, humid, roomTemp) {
  let status = 'normal';
  let skinText = '';

  // 1. Skin Temp (MLX90614)
  if (temp < 25 || temp > 40) {
    status = 'urgent';
    skinText = `Cảm biến hỏng hoặc lắp sai (Nhiệt độ da ${temp}°C ngoài khoảng 25-40°C).`;
  } else if (temp > 37.5) {
    status = 'warning';
    skinText = `Nhiệt độ da cao (${temp}°C), nguy cơ kích ứng/sốt.`;
  } else {
    skinText = `Nhiệt độ da ổn định (${temp}°C).`;
  }

  // 2. Room Climate (DHT22)
  let roomTempText = 'Nhiệt độ phòng bình thường.';
  if (roomTemp != null) {
    const rt = parseFloat(roomTemp);
    if (rt > 30) {
      roomTempText = `Phòng quá nóng (${rt}°C).`;
      if (status !== 'urgent') status = 'warning';
    } else if (rt < 18) {
      roomTempText = `Phòng quá lạnh (${rt}°C).`;
      if (status !== 'urgent') status = 'warning';
    } else {
      roomTempText = `Nhiệt độ phòng dễ chịu (${rt}°C).`;
    }
  }

  let roomHumidText = 'Độ ẩm phòng bình thường.';
  if (humid != null) {
    const rh = parseFloat(humid);
    if (rh > 75) {
      roomHumidText = `Phòng quá ẩm (${rh}% - nguy cơ kích ứng).`;
      if (status !== 'urgent') status = 'warning';
    } else if (rh < 40) {
      roomHumidText = `Phòng quá khô (${rh}% - dễ gây khô da).`;
      if (status !== 'urgent') status = 'warning';
    } else {
      roomHumidText = `Độ ẩm phòng dễ chịu (${rh}%).`;
    }
  }

  const diagnosisText = `${skinText} | ${roomTempText} | ${roomHumidText}`;
  return { status, text: diagnosisText };
}

exports.nhanDuLieuESP = async (req, res) => {
  let conn = null;
  let dbAvailable = true;
  try {
    console.log('[DeviceController] Nhận dữ liệu từ ESP32:', JSON.stringify(req.body));
    console.log('DEBUG 1');
    
    // Extract sensor data from request
    const { device_tag, deviceTag, device_mac, mac_address, temperature, humidity, mac, temp, hum, t, h, id, room_temperature, room_temp, roomTemp, rt } = req.body;
    const deviceTagValue = device_tag || deviceTag;
    const macAddress = device_mac || mac_address || mac || id;
    const temperatureRaw = temperature ?? temp ?? t;
    const humidityRaw = humidity ?? hum ?? h;
    const roomTemperatureRaw = room_temperature ?? room_temp ?? roomTemp ?? rt ?? null;

    // Validate required fields
    if ((!deviceTagValue && !macAddress) || temperatureRaw == null || humidityRaw == null) {
      return res.status(400).json({ error: 'Thiếu deviceTag hoặc mac_address, và thiếu dữ liệu cảm biến.' });
    }

    // Try to get database connection
    try {
      conn = await pool.getConnection();
      console.log('[DeviceController] Kết nối DB thành công');
      console.log('STEP 1');
    } catch (dbErr) {
      console.warn('[DeviceController] Database không available, sử dụng fallback mode:', dbErr.message);
      dbAvailable = false;
    }

    const tempVal = parseFloat(temperatureRaw);
    const humidVal = parseFloat(humidityRaw);
    const roomTempVal = roomTemperatureRaw != null ? parseFloat(roomTemperatureRaw) : null;

    // 2. Perform diagnosis (works even without DB)
    const diagnosis = diagnose(tempVal, humidVal, roomTempVal);
    console.log('DEBUG 2');
    console.log('[DeviceController] Diagnosis:', diagnosis.status, '-', diagnosis.text);
    console.log('A');

    // If database is available, save to DB
    if (dbAvailable && conn) {
      try {
        // 1. Find device by tag or MAC address
        const [rows] = await conn.query(
          `SELECT id, patient_id, status, mac_address, device_tag FROM devices WHERE device_tag = ? OR mac_address = ? LIMIT 1`,
          [deviceTagValue || '', macAddress || '']
        );
        console.log('B');
        let device = rows[0];
        console.log('DEBUG 3', device);
        console.log('C');

        if (!device) {
          // Nếu chưa có device và có patient đang online đợi tag này, tạo auto-claim
          if (deviceTagValue && pendingDeviceClaims?.has(deviceTagValue)) {
            const { userId } = pendingDeviceClaims.get(deviceTagValue);
            const [[profile]] = await conn.query('SELECT id FROM patient_profiles WHERE user_id = ? LIMIT 1', [userId]);
            if (profile) {
              const newDeviceId = crypto.randomUUID ? crypto.randomUUID() : require('crypto').randomUUID();
              await conn.query(
                'INSERT INTO devices (id, mac_address, device_tag, status, location, patient_id, created_at) VALUES (?, ?, ?, ?, ?, ?, NOW())',
                [newDeviceId, macAddress || deviceTagValue, deviceTagValue, 'active', 'Auto-claimed device', profile.id]
              );
              device = { id: newDeviceId, patient_id: profile.id, status: 'active', mac_address: macAddress || deviceTagValue, device_tag: deviceTagValue };
            }
          }

          if (!device) {
            return res.status(404).json({ error: `Không tìm thấy thiết bị: ${deviceTagValue || macAddress}` });
          }
        }

        if (!device.patient_id && pendingDeviceClaims?.has(deviceTagValue || macAddress)) {
          const claimKey = deviceTagValue || macAddress;
          const { userId } = pendingDeviceClaims.get(claimKey);
          const [[profile]] = await conn.query('SELECT id FROM patient_profiles WHERE user_id = ? LIMIT 1', [userId]);
          if (profile) {
            await conn.query('UPDATE devices SET patient_id = ?, status = ?, device_tag = ?, mac_address = ? WHERE id = ?', [profile.id, 'active', deviceTagValue || device.device_tag, macAddress || device.mac_address, device.id]);
            device.patient_id = profile.id;
            device.mac_address = macAddress || device.mac_address;
            device.device_tag = deviceTagValue || device.device_tag;
          }
        }

        if (!device.patient_id) {
          return res.status(409).json({ error: 'Thiết bị chưa được gán cho bệnh nhân. Vui lòng claim thiết bị trước.' });
        }

        if (deviceTagValue && !device.device_tag) {
          await conn.query('UPDATE devices SET device_tag = ? WHERE id = ?', [deviceTagValue, device.id]);
        }

        // Always insert sensor_logs (patient_id may be null)
        await conn.query(
          `INSERT INTO sensor_logs (device_id, patient_id, temperature, humidity, room_temperature, recorded_at)
           VALUES (?, ?, ?, ?, ?, NOW())`,
          [device.id, device.patient_id || null, tempVal, humidVal, roomTempVal]
        );
        console.log('D');
        // If device assigned to a patient, insert clinical diagnosis and update device status on urgent
        if (device.patient_id) {
          await conn.query(
            `INSERT INTO clinical_diagnoses (id, patient_id, device_id, temperature, humidity, room_temperature, diagnosis_text, status, created_at)
             VALUES (UUID(), ?, ?, ?, ?, ?, ?, ?, NOW())`,
            [device.patient_id, device.id, tempVal, humidVal, roomTempVal, diagnosis.text, diagnosis.status]
          );

          if (diagnosis.status === 'urgent') {
            await conn.query("UPDATE devices SET status = 'error' WHERE id = ?", [device.id]);
          }
        }

        // Emit realtime event to connected clients (scoped):
        try {
          console.log('STEP PAYLOAD');
          console.log('DEBUG 4');
          const payload = {
            deviceId: device.id,
            macAddress: macAddress,
            temperature: tempVal,
            humidity: humidVal,
            roomTemperature: roomTempVal,
            patientId: device.patient_id || null,
            diagnosis: diagnosis,
            saved: !!device.patient_id
          };
          console.log('DEBUG 5');

          // If device is assigned to a patient, emit only to that patient's user room
          if (device.patient_id) {
            const [[profile]] = await conn.query('SELECT user_id FROM patient_profiles WHERE id = ? LIMIT 1', [device.patient_id]);
            if (profile && profile.user_id) {
              realtime && realtime.to(`user:${profile.user_id}`).emit('sensor-data', payload);
            }
          }

         // Also emit to monitoring room for clinicians/engineers/admins
        console.log('[SOCKET] Emit monitor START');
        console.log('[SOCKET] Payload:', payload);
        console.log('STEP EMIT');
        console.log('DEBUG 6');
        realtime && realtime.to('monitor').emit('sensor-data', payload);

        console.log('[SOCKET] Emit monitor DONE');
        } catch (e) { console.error('[Realtime emit error]', e && e.message ? e.message : e) }
      } catch (queryErr) {
        console.error('[DeviceController] Database query error:', queryErr.message);
        throw queryErr;
      }
    } else {
      // ─── DEMO MODE: No database, but still emit realtime + update in-memory state ───
      console.log('[DeviceController] DEMO MODE - Phát sóng dữ liệu realtime qua Socket.IO...');

      // Find device in mockDevices by tag or MAC
      const mockDevices = require('../server').getMockDevices ? require('../server').getMockDevices() : [];
      const matchedDevice = mockDevices.find(d =>
        (deviceTagValue && (d.deviceTag === deviceTagValue || d.deviceId === deviceTagValue)) ||
        (macAddress && d.macAddress === macAddress)
      );

      const patientId = matchedDevice ? matchedDevice.patientId : null;

      const payload = {
        deviceId: matchedDevice ? matchedDevice.id : (deviceTagValue || macAddress),
        deviceTag: deviceTagValue || (matchedDevice ? matchedDevice.deviceTag : null),
        macAddress: macAddress,
        temperature: tempVal,
        humidity: humidVal,
        roomTemperature: roomTempVal,
        patientId: patientId,
        diagnosis: diagnosis,
        saved: false,
        mode: 'demo'
      };

      // Emit to monitor room (clinicians/admin)
      if (realtime) {
        realtime.to('monitor').emit('sensor-data', payload);
        console.log('[DeviceController] Emit sensor-data to monitor room OK');
      }

      // If device is assigned to a patient, also emit to that patient's room
      if (patientId && realtime) {
        realtime.to(`patient:${patientId}`).emit('sensor-data', payload);
        console.log(`[DeviceController] Emit sensor-data to patient:${patientId} room OK`);
      }

      // Also check if any patient is waiting for this device tag (pending claim)
      if (pendingDeviceClaims && deviceTagValue && pendingDeviceClaims.has(deviceTagValue)) {
        const { userId } = pendingDeviceClaims.get(deviceTagValue);
        if (realtime) {
          realtime.to(`user:${userId}`).emit('sensor-data', payload);
          realtime.to(`user:${userId}`).emit('device-claimed', { deviceTag: deviceTagValue, macAddress });
          console.log(`[DeviceController] Emit sensor-data to user:${userId} (pending claim) OK`);
        }
      }
    }
    console.log('DEBUG 7');
    res.status(200).json({
      status: 'success',
      diagnosis: diagnosis.text,
      clinical_status: diagnosis.status,
      saved: !!(dbAvailable && conn),
      mode: dbAvailable ? 'database' : 'demo'
    });

  } catch (err) {
    console.error('[DeviceController] Chi tiết lỗi:', {
      message: err.message,
      code: err.code,
      errno: err.errno,
      sqlState: err.sqlState,
      sql: err.sql
    });
    if (!res.headersSent) res.status(500).json({ error: 'Lỗi server: ' + (err.message || 'Unknown error') });
  } finally {
    if (conn) try { conn.release(); } catch(e){}
  }
};
