import { prisma } from './prisma';

export interface AutomationLog {
  id: string;
  type:
    | 'AGENDAMENTO'
    | 'REMARCACAO'
    | 'CANCELAMENTO'
    | 'CONFIRMACAO_PRESENCA'
    | 'FILA_NOTIFICACAO'
    | 'FILA_RECUPERADA'
    | 'FILA_RECUSA'
    | 'ATENDIMENTO_HUMANO';
  title: string;
  description: string;
  patientName: string;
  patientPhone: string;
  patientCpf?: string | null;
  appointmentDate?: string;
  slotTime?: string;
  details?: Record<string, any>;
  origin: 'WHATSAPP_SOFIA' | 'SISTEMA_AUTO' | 'FILA_ESPERA' | 'PAINEL' | 'PAINEL_SECRETARIA';
  createdAt: string;
}

const SYSTEM_CLEARED_TYPE = 'SYSTEM_CLEARED';

function mapRowToLog(row: {
  id: string;
  type: string;
  title: string;
  description: string;
  patientName: string;
  patientPhone: string;
  patientCpf: string | null;
  appointmentDate: string | null;
  slotTime: string | null;
  details: string | null;
  origin: string;
  createdAt: Date;
}): AutomationLog {
  let parsedDetails: Record<string, any> | undefined;
  if (row.details) {
    try {
      parsedDetails = JSON.parse(row.details);
    } catch {
      parsedDetails = undefined;
    }
  }
  return {
    id: row.id,
    type: row.type as AutomationLog['type'],
    title: row.title,
    description: row.description,
    patientName: row.patientName,
    patientPhone: row.patientPhone,
    patientCpf: row.patientCpf,
    appointmentDate: row.appointmentDate ?? undefined,
    slotTime: row.slotTime ?? undefined,
    details: parsedDetails,
    origin: row.origin as AutomationLog['origin'],
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Registra um evento executado pela automação ou pela IA Sofia
 */
export async function logAutomationAction(
  data: Omit<AutomationLog, 'id' | 'createdAt'>
): Promise<AutomationLog> {
  try {
    const created = await prisma.automationLog.create({
      data: {
        type: data.type,
        title: data.title,
        description: data.description,
        patientName: data.patientName,
        patientPhone: data.patientPhone,
        patientCpf: data.patientCpf ?? null,
        appointmentDate: data.appointmentDate ?? null,
        slotTime: data.slotTime ?? null,
        details: data.details ? JSON.stringify(data.details) : null,
        origin: data.origin,
      },
    });

    console.log(`📡 [Ações da Automação] [${data.type}] ${data.title} - ${data.patientName}`);
    return mapRowToLog(created);
  } catch (err) {
    console.warn('⚠️ [AutomationLog] Erro ao gravar no banco:', err);
    return {
      id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      ...data,
      createdAt: new Date().toISOString(),
    };
  }
}

/**
 * Retorna os logs da automação persistidos no PostgreSQL.
 * Se a tabela estiver completamente vazia na primeira execução,
 * sintetiza eventos a partir do histórico real do banco e persiste uma única vez.
 */
export async function getAutomationLogs(): Promise<AutomationLog[]> {
  try {
    const rows = await prisma.automationLog.findMany({
      take: 200,
      orderBy: { createdAt: 'desc' },
    });

    if (rows.length > 0) {
      return rows
        .filter((r) => r.type !== SYSTEM_CLEARED_TYPE)
        .map(mapRowToLog);
    }

    // População inicial única baseada nas ações reais recentes do banco
    const synthesized: Array<Omit<AutomationLog, 'id'> & { createdAtDate: Date }> = [];

    const recentAppointments = await prisma.appointment.findMany({
      take: 15,
      orderBy: { updatedAt: 'desc' },
      include: { patient: true },
    });

    for (const appt of recentAppointments) {
      const dt = new Date(appt.startTime);
      const dateDisp = dt.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' });
      const timeDisp = dt.toLocaleTimeString('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        hour: '2-digit',
        minute: '2-digit',
      });

      if (appt.status === 'CANCELADO' || appt.status === 'CANCELED') {
        synthesized.push({
          type: 'CANCELAMENTO',
          title: 'Consulta Desmarcada',
          description: `Consulta de ${appt.patient.name} marcada para ${dateDisp} às ${timeDisp} foi desmarcada via WhatsApp.`,
          patientName: appt.patient.name,
          patientPhone: appt.patient.phone,
          patientCpf: appt.patient.cpf,
          appointmentDate: dateDisp,
          slotTime: timeDisp,
          origin: 'WHATSAPP_SOFIA',
          createdAt: (appt.updatedAt || appt.createdAt).toISOString(),
          createdAtDate: appt.updatedAt || appt.createdAt,
        });
      } else if (appt.notes?.includes('Fila de Espera') || appt.notes?.includes('Encaixe')) {
        synthesized.push({
          type: 'FILA_RECUPERADA',
          title: 'Vaga Recuperada pela Fila de Espera',
          description: `A vaga de ${dateDisp} às ${timeDisp} foi ocupada automaticamente por ${appt.patient.name} via Fila de Espera WhatsApp.`,
          patientName: appt.patient.name,
          patientPhone: appt.patient.phone,
          patientCpf: appt.patient.cpf,
          appointmentDate: dateDisp,
          slotTime: timeDisp,
          origin: 'FILA_ESPERA',
          createdAt: appt.createdAt.toISOString(),
          createdAtDate: appt.createdAt,
        });
      } else {
        synthesized.push({
          type: 'AGENDAMENTO',
          title: 'Agendamento Realizado',
          description: `Consulta agendada para ${appt.patient.name} em ${dateDisp} às ${timeDisp} via Sofia.`,
          patientName: appt.patient.name,
          patientPhone: appt.patient.phone,
          patientCpf: appt.patient.cpf,
          appointmentDate: dateDisp,
          slotTime: timeDisp,
          origin: 'WHATSAPP_SOFIA',
          createdAt: appt.createdAt.toISOString(),
          createdAtDate: appt.createdAt,
        });
      }
    }

    const pAny = prisma as any;
    if (pAny.waitlist) {
      const waitlistItems = await pAny.waitlist.findMany({
        take: 10,
        orderBy: { updatedAt: 'desc' },
      });

      for (const w of waitlistItems) {
        if (w.status === 'NOTIFICADO' && w.offeredSlot) {
          try {
            const slot = typeof w.offeredSlot === 'string' ? JSON.parse(w.offeredSlot) : w.offeredSlot;
            const createdDate = w.notifiedAt ? new Date(w.notifiedAt) : new Date(w.updatedAt);
            synthesized.push({
              type: 'FILA_NOTIFICACAO',
              title: 'Vaga Ofertada para Fila de Espera',
              description: `Vaga de ${slot.dateDisplay} às ${slot.timeDisplay} ofertada prioritariamente para ${w.patientName} via WhatsApp.`,
              patientName: w.patientName,
              patientPhone: w.patientPhone,
              appointmentDate: slot.dateDisplay,
              slotTime: slot.timeDisplay,
              origin: 'FILA_ESPERA',
              createdAt: createdDate.toISOString(),
              createdAtDate: createdDate,
            });
          } catch {}
        }
      }
    }

    if (synthesized.length > 0) {
      await prisma.automationLog.createMany({
        data: synthesized.map((s) => ({
          type: s.type,
          title: s.title,
          description: s.description,
          patientName: s.patientName,
          patientPhone: s.patientPhone,
          patientCpf: s.patientCpf ?? null,
          appointmentDate: s.appointmentDate ?? null,
          slotTime: s.slotTime ?? null,
          origin: s.origin,
          createdAt: s.createdAtDate,
        })),
      });

      const seededRows = await prisma.automationLog.findMany({
        take: 200,
        orderBy: { createdAt: 'desc' },
      });
      return seededRows.map(mapRowToLog);
    }

    return [];
  } catch (e) {
    console.warn('⚠️ [AutomationLog] Erro ao buscar logs no banco:', e);
    return [];
  }
}

/**
 * Limpa todos os logs da automação (mantendo marcador para evitar re-seed automático)
 */
export async function clearAutomationLogs(): Promise<void> {
  await prisma.automationLog.deleteMany({});
  await prisma.automationLog.create({
    data: {
      type: SYSTEM_CLEARED_TYPE,
      title: 'Histórico limpo',
      description: 'Histórico limpo manualmente pelo painel',
      patientName: '-',
      patientPhone: '-',
      origin: 'PAINEL',
    },
  });
}
