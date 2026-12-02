import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { sendWhatsAppMessage } from '@/lib/whatsapp/client';
import { requireAuth } from '@/lib/apiAuth';
import { formatBRT, formatBRTShort, formatDoctorHonorific } from '@/lib/ai/tools';
import { logAutomationAction } from '@/lib/automation-log';

export const dynamic = 'force-dynamic';

async function runCronReminders(req: NextRequest) {
  try {
    // Aceita o token do cron (Authorization: Bearer <CRON_SECRET>) ou um usuário logado no painel
    const denied = await requireAuth(req, { allowCron: true });
    if (denied) return denied;

    const now = new Date();
    const next24h = new Date(now.getTime() + 24 * 60 * 60 * 1000);

    // Buscar agendamentos ainda não lembrados nas próximas 24h
    const upcomingAppointments = await prisma.appointment.findMany({
      where: {
        startTime: {
          gte: now,
          lte: next24h,
        },
        status: { in: ['AGENDADO', 'SCHEDULED'] },
        reminderSentAt: null,
      },
      include: {
        patient: true,
        clinic: true,
      },
    });

    console.log(`⏰ [CRON Reminders] Encontrados ${upcomingAppointments.length} agendamentos para lembrar nas próximas 24h.`);

    const reminderResults = [];
    let sentCount = 0;

    for (const appt of upcomingAppointments) {
      const cleanPhone = (appt.patient.phone || '').split('-')[0].replace(/\D/g, '');
      if (!cleanPhone || cleanPhone.length < 10) {
        reminderResults.push({
          appointmentId: appt.id,
          patientName: appt.patient.name,
          phone: appt.patient.phone,
          sent: false,
          error: 'Telefone inválido',
        });
        continue;
      }

      const startDate = new Date(appt.startTime);
      const dataFormatada = formatBRT(startDate, true);
      const shortFormatted = formatBRTShort(startDate);

      let meta: any = {};
      try {
        if (appt.clinic.workingHours) {
          const wh = typeof appt.clinic.workingHours === 'string'
            ? JSON.parse(appt.clinic.workingHours)
            : appt.clinic.workingHours;
          meta = wh?.meta || {};
        }
      } catch {}

      const clinicAddr = appt.clinic.address || 'Consultório Médico';
      const mapsUrl = meta.googleMapsUrl || `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(clinicAddr)}`;
      const wazeUrl = meta.wazeUrl || `https://waze.com/ul?q=${encodeURIComponent(clinicAddr)}&navigate=yes`;
      const parkingTips = meta.parkingTips || 'Vagas rotativas e estacionamento conveniado nas proximidades do consultório.';
      const doctorDisplay = formatDoctorHonorific(appt.clinic.doctorName || appt.clinic.name);

      const reminderText = `Olá *${appt.patient.name}*! Tudo bem? 😊\n\nLembramos que sua consulta está agendada para *${dataFormatada}*, no consultório de *${doctorDisplay}*.\n\n📍 *Como Chegar & Localização:*\n🏢 *Endereço:* ${clinicAddr}\n🗺️ *Google Maps:* ${mapsUrl}\n🚗 *Waze:* ${wazeUrl}\n🅿️ *Estacionamento:* ${parkingTips}\n\nPor favor, confirme sua presença:\n- Digite *1* ou *Sim* para *CONFIRMAR*\n- Digite *2* ou *Reagendar* para ver outros horários vagos\n- Digite *3* ou *Desmarcar* para liberar o horário.`;

      // Disparar via WhatsApp API antes de marcar como enviado
      const result = await sendWhatsAppMessage(cleanPhone, reminderText);

      if (result.success) {
        sentCount++;

        // Marcar reminderSentAt para evitar envios duplicados caso o cron rode novamente
        await prisma.appointment.update({
          where: { id: appt.id },
          data: { reminderSentAt: new Date() },
        });

        // Registrar mensagem no histórico da conversa
        await prisma.message.create({
          data: {
            clinicId: appt.clinicId,
            patientId: appt.patientId,
            role: 'assistant',
            content: reminderText,
          },
        }).catch((e) => console.warn('Aviso ao salvar mensagem de lembrete:', e));

        // Registrar no feed de Ações da Automação
        logAutomationAction({
          type: 'CONFIRMACAO_PRESENCA',
          title: 'Lembrete D-1 (24h) Enviado',
          description: `Lembrete automático das próximas 24h enviado via WhatsApp para ${appt.patient.name} (${dataFormatada}).`,
          patientName: appt.patient.name,
          patientPhone: cleanPhone,
          patientCpf: appt.patient.cpf,
          appointmentDate: shortFormatted.split(' às')[0]?.trim(),
          slotTime: shortFormatted.split(' às')[1]?.trim(),
          origin: 'SISTEMA_AUTO',
        }).catch(() => {});
      }

      reminderResults.push({
        appointmentId: appt.id,
        patientName: appt.patient.name,
        phone: cleanPhone,
        sent: result.success,
        error: result.error,
      });
    }

    return NextResponse.json({
      success: true,
      processed: sentCount,
      found: upcomingAppointments.length,
      details: reminderResults,
    });
  } catch (error: any) {
    console.error('❌ Erro no cron de lembretes:', error);
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

// GET /api/appointments/cron-reminders - Usado pelo Vercel Cron nativo
export async function GET(req: NextRequest) {
  return runCronReminders(req);
}

// POST /api/appointments/cron-reminders - Usado pelo botão manual do painel ou agendadores externos
export async function POST(req: NextRequest) {
  return runCronReminders(req);
}
