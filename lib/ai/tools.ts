import { prisma } from '@/lib/prisma';
import { addMinutes, isAfter, isBefore } from 'date-fns';
import { notifyFirstInWaitlistForVacatedSlot, addToWaitlist, updateWaitlistEntry } from '@/lib/waitlist';
import { sendWhatsAppMessage } from '@/lib/whatsapp/client';
import { logAutomationAction } from '@/lib/automation-log';

export interface ToolResult {
  success: boolean;
  message: string;
  data?: any;
}

/**
 * Converte qualquer string de data (ex: "13/11", "13/11/2026", "2026-11-13", "13 de novembro", "13/11 14:15")
 * interpretando explicitamente no fuso de Brasília (UTC-3).
 */
export function parseBRT(dateInput: string): Date {
  if (!dateInput || typeof dateInput !== 'string') return new Date();
  let str = dateInput.trim();

  let timePart = '';
  if (str.includes('T')) {
    const split = str.split('T');
    str = split[0].trim();
    timePart = split[1]?.trim() || '';
  } else if (str.includes(' ')) {
    const split = str.split(' ');
    if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(split[1])) {
      str = split[0].trim();
      timePart = split[1].trim();
    }
  }

  const now = new Date();
  const lowerStr = str.toLowerCase();
  if (lowerStr === 'hoje') {
    return now;
  }
  if (lowerStr === 'amanha' || lowerStr === 'amanhã') {
    const tmrw = new Date(now);
    tmrw.setDate(tmrw.getDate() + 1);
    return tmrw;
  }

  const currentYear = now.getFullYear();

  let year = currentYear;
  let month = -1;
  let day = -1;

  const mesesMap: Record<string, number> = {
    janeiro: 1, jan: 1,
    fevereiro: 2, fev: 2,
    marco: 3, mar: 3, março: 3,
    abril: 4, abr: 4,
    maio: 5, mai: 5,
    junho: 6, jun: 6,
    julho: 7, jul: 7,
    agosto: 8, ago: 8,
    setembro: 9, set: 9,
    outubro: 10, out: 10,
    novembro: 11, nov: 11,
    dezembro: 12, dez: 12,
  };

  const nomeMesMatch = str.toLowerCase().match(/(\d{1,2})\s*(?:de)?\s*([a-zçãé]+)(?:\s*(?:de)?\s*(\d{2,4}))?/i);
  if (nomeMesMatch && mesesMap[nomeMesMatch[2]]) {
    day = parseInt(nomeMesMatch[1], 10);
    month = mesesMap[nomeMesMatch[2]];
    if (nomeMesMatch[3]) {
      year = parseInt(nomeMesMatch[3].length === 2 ? `20${nomeMesMatch[3]}` : nomeMesMatch[3], 10);
    }
  }

  if (month === -1) {
    if (str.includes('/')) {
      const parts = str.split('/');
      if (parts.length === 3) {
        day = parseInt(parts[0], 10);
        month = parseInt(parts[1], 10);
        year = parseInt(parts[2].length === 2 ? `20${parts[2]}` : parts[2], 10);
      } else if (parts.length === 2) {
        day = parseInt(parts[0], 10);
        month = parseInt(parts[1], 10);
        year = currentYear;
      }
    } else if (str.includes('-')) {
      const parts = str.split('-');
      if (parts.length === 3) {
        if (parts[0].length === 4) {
          year = parseInt(parts[0], 10);
          month = parseInt(parts[1], 10);
          day = parseInt(parts[2], 10);
        } else {
          day = parseInt(parts[0], 10);
          month = parseInt(parts[1], 10);
          year = parseInt(parts[2].length === 2 ? `20${parts[2]}` : parts[2], 10);
        }
      } else if (parts.length === 2) {
        day = parseInt(parts[0], 10);
        month = parseInt(parts[1], 10);
        year = currentYear;
      }
    }
  }

  if (day > 0 && month > 0 && year > 0) {
    const mStr = String(month).padStart(2, '0');
    const dStr = String(day).padStart(2, '0');
    let tStr = timePart || '00:00:00';
    if (tStr.length === 5) tStr += ':00';
    const isoString = `${year}-${mStr}-${dStr}T${tStr}-03:00`;
    const dt = new Date(isoString);
    if (!isNaN(dt.getTime())) return dt;
  }

  const fallback = new Date(dateInput);
  return !isNaN(fallback.getTime()) ? fallback : new Date();
}

/**
 * Formata um objeto Date para o horário de Brasília (UTC-3 / America/Sao_Paulo)
 */
export function formatBRT(date: Date, includeDayOfWeek: boolean = true): string {
  const formatter = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    weekday: includeDayOfWeek ? 'long' : undefined,
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return formatter.format(date);
}

/**
 * Seleciona até `maxCount` horários distribuídos de forma equilibrada ao longo da lista
 */
export function pickRepresentativeSlots(slots: string[], maxCount: number): string[] {
  if (!slots || slots.length <= maxCount) return slots || [];
  if (maxCount <= 0) return [];
  if (maxCount === 1) return [slots[0]];
  if (maxCount === 2) {
    return [slots[0], slots[slots.length - 1]];
  }
  const step = (slots.length - 1) / (maxCount - 1);
  const result: string[] = [];
  for (let i = 0; i < maxCount; i++) {
    const idx = Math.round(i * step);
    if (!result.includes(slots[idx])) {
      result.push(slots[idx]);
    }
  }
  return result;
}

export function formatBRTShort(date: Date): string {
  const formatter = new Intl.DateTimeFormat('pt-BR', {
    timeZone: 'America/Sao_Paulo',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return formatter.format(date).replace(',', ' às');
}

/**
 * Localiza o paciente titular correspondente a um número de telefone com proteção estrita contra colisão de dependentes (que possuem sufixo '-2', '-3', etc.).
 */
export async function findPatientByPhone(telefone: string, clinicId?: string) {
  const cleanPhone = telefone.replace(/\D/g, '');
  const last8 = cleanPhone.slice(-8);

  // 1. Busca pelo telefone exato do titular
  let patient = await prisma.patient.findFirst({
    where: {
      ...(clinicId ? { clinicId } : {}),
      phone: {
        in: [
          `+${cleanPhone}`,
          cleanPhone,
          `+55${cleanPhone}`,
          cleanPhone.replace(/^55/, ''),
        ],
      },
    },
    orderBy: { createdAt: 'asc' },
  });

  // 2. Se não achou exato, busca pelos últimos 8 dígitos EXCLUINDO dependentes (que contêm hífen '-')
  if (!patient) {
    patient = await prisma.patient.findFirst({
      where: {
        ...(clinicId ? { clinicId } : {}),
        phone: { contains: last8 },
        NOT: { phone: { contains: '-' } },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  // 3. Fallback genérico ordenando pelo mais antigo (titular)
  if (!patient) {
    patient = await prisma.patient.findFirst({
      where: {
        ...(clinicId ? { clinicId } : {}),
        phone: { contains: last8 },
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  return patient;
}

/**
 * Formata o honorífico médico (Dr. ou Dra.) de forma natural e elegante, eliminando a forma genérica 'Dr(a).'
 */
export function formatDoctorHonorific(name?: string | null): string {
  if (!name || name === 'médico' || name === 'médico(a)') return 'médico(a)';
  const trimmed = name.trim();
  if (/^dr\b/i.test(trimmed) || /^dra\b/i.test(trimmed)) {
    return trimmed;
  }
  const firstName = trimmed.split(' ')[0].toLowerCase();
  const commonFemaleNames = [
    'silvia', 'mariana', 'helena', 'carolina', 'patricia', 'juliana', 'aline', 'camila',
    'beatriz', 'fernanda', 'amanda', 'larissa', 'marina', 'leticia', 'gabriela', 'paula',
    'luisa', 'luiza', 'claudia', 'ana', 'maria', 'renata', 'monica', 'daniela', 'debora',
    'vanessa', 'tatiana', 'elizabeth', 'adriana', 'cristina', 'bianca', 'roberta'
  ];
  const femaleEndings = ['a', 'ia', 'is', 'ne', 'le', 'te', 'ce'];
  const maleExceptions = ['lucas', 'matias', 'alexandre', 'jorge', 'andre', 'felipe', 'guilherme', 'vicente'];
  const isFemale = commonFemaleNames.includes(firstName) ||
    (femaleEndings.some((end) => firstName.endsWith(end)) && !maleExceptions.includes(firstName));

  return isFemale ? `Dra. ${trimmed}` : `Dr. ${trimmed}`;
}

/**
 * SEGURANÇA E PRIVACIDADE (LGPD):
 * Verifica se o paciente alvo é o próprio solicitante OU um dependente diretamente vinculado a ele.
 * Garante que apenas o paciente ou o responsável de seus dependentes possam consultar ou desmarcar consultas.
 * Bloqueia estritamente qualquer tentativa de terceiros de consultar ou desmarcar consultas alheias.
 */
export async function isPatientOrDependentOfCaller(
  targetPatient: {
    id: string;
    name: string;
    phone: string;
    notes?: string | null;
    cpf?: string | null;
  },
  callerPhone: string,
  callerPatientId?: string,
  clinicId?: string
): Promise<{ isAllowed: boolean; isSelf: boolean; isDependent: boolean; reason?: string }> {
  const cleanCaller = (callerPhone || '').replace(/\D/g, '');
  const last8Caller = cleanCaller.slice(-8);

  const cleanTarget = (targetPatient.phone || '').replace(/\D/g, '');
  const last8Target = cleanTarget.slice(-8);

  // 1. Caso direto: o paciente alvo é o próprio solicitante por ID
  if (callerPatientId && targetPatient.id === callerPatientId) {
    return { isAllowed: true, isSelf: true, isDependent: false };
  }

  // 2. Caso direto: mesmo telefone exato ou mesmos dígitos principais (sem sufixo de dependente)
  const targetHasSuffix = targetPatient.phone.includes('-');
  if (last8Caller && last8Target && last8Caller === last8Target && !targetHasSuffix) {
    return { isAllowed: true, isSelf: true, isDependent: false };
  }

  // 3. Caso dependente: telefone com sufixo originado da mesma linha (ex: +5511999999999-2)
  if (last8Caller && targetHasSuffix && (cleanTarget.includes(last8Caller) || targetPatient.phone.includes(last8Caller))) {
    return { isAllowed: true, isSelf: false, isDependent: true };
  }

  // 4. Caso dependente: compartilha o mesmo número de telefone do titular
  if (last8Caller && last8Target && last8Caller === last8Target) {
    return { isAllowed: true, isSelf: false, isDependent: true };
  }

  // 5. Caso dependente: notas do paciente alvo indicam vínculo com o titular
  const targetNotes = targetPatient.notes || '';
  if (
    last8Caller &&
    (targetNotes.includes(last8Caller) ||
      targetNotes.includes(cleanCaller) ||
      targetNotes.toLowerCase().includes('titular:') ||
      targetNotes.toLowerCase().includes('cadastrado via whatsapp por titular'))
  ) {
    return { isAllowed: true, isSelf: false, isDependent: true };
  }

  // 6. Consultar registro do titular para verificar se há menção ao dependente em suas notas
  try {
    let titular = null;
    if (callerPatientId) {
      titular = await prisma.patient.findUnique({ where: { id: callerPatientId } });
    }
    if (!titular && last8Caller) {
      titular = await findPatientByPhone(callerPhone, clinicId);
    }

    if (titular) {
      if (titular.id === targetPatient.id) {
        return { isAllowed: true, isSelf: true, isDependent: false };
      }

      const titularNotes = titular.notes || '';
      const cleanTargetName = targetPatient.name.trim().toLowerCase();

      if (
        cleanTargetName &&
        cleanTargetName !== 'paciente' &&
        (titularNotes.toLowerCase().includes(cleanTargetName) ||
          targetNotes.toLowerCase().includes(titular.name.trim().toLowerCase()) ||
          (titular.cpf && targetNotes.includes(titular.cpf.replace(/\D/g, ''))))
      ) {
        return { isAllowed: true, isSelf: false, isDependent: true };
      }
    }
  } catch (err) {
    console.error('Erro ao verificar relação de dependente:', err);
  }

  // Se nenhum critério for atendido, trata-se de um TERCEIRO
  return {
    isAllowed: false,
    isSelf: false,
    isDependent: false,
    reason: 'Paciente não pertence ao titular nem é dependente vinculado à linha de contato.',
  };
}

/**
 * 1. BUSCAR CONSULTA ATUAL DO PACIENTE
 */
export async function buscarConsultaAtual(
  telefonePaciente: string,
  clinicId?: string,
  nomePaciente?: string,
  cpfPaciente?: string,
  callerPhone?: string,
  callerPatientId?: string
): Promise<ToolResult> {
  try {
    const now = new Date();
    const effectiveCallerPhone = callerPhone || telefonePaciente || '';
    const cleanPhone = effectiveCallerPhone.replace(/\D/g, '');
    const last8 = cleanPhone.slice(-8);

    let targetPatients: { id: string; name: string; phone: string; cpf?: string | null; notes?: string | null }[] = [];

    // 1. Se foi informado nomePaciente ou cpfPaciente (busca para dependente vinculado)
    if (nomePaciente || cpfPaciente) {
      const cleanNome = (nomePaciente || '').trim();
      const cleanCpf = (cpfPaciente || '').replace(/\D/g, '');

      const found = await prisma.patient.findMany({
        where: {
          ...(clinicId ? { clinicId } : {}),
          OR: [
            ...(cleanCpf ? [
              { cpf: cleanCpf },
              { cpf: { contains: cleanCpf } },
            ] : []),
            ...(cleanNome ? [
              { name: { equals: cleanNome, mode: 'insensitive' as const } },
              { name: { contains: cleanNome, mode: 'insensitive' as const } },
            ] : []),
          ],
        },
      });

      if (found.length === 0) {
        return {
          success: false,
          message: `Nenhum cadastro de paciente encontrado com o nome "${nomePaciente || ''}"${cpfPaciente ? ` ou CPF ${cpfPaciente}` : ''}. Por favor, confirme o nome completo ou CPF para localizarmos.`,
        };
      }

      // SEGURANÇA E PRIVACIDADE (LGPD):
      // Apenas o próprio paciente ou seus dependentes diretamente vinculados podem ser consultados ou desmarcados.
      // TERCEIROS SÃO ESTRITAMENTE BLOQUEADOS!
      const allowedPatients: typeof found = [];
      for (const p of found) {
        const check = await isPatientOrDependentOfCaller(p, effectiveCallerPhone, callerPatientId, clinicId);
        if (check.isAllowed) {
          allowedPatients.push(p);
        }
      }

      if (allowedPatients.length === 0) {
        console.warn(
          `🚨 [Segurança] Tentativa de consulta de agendamento de terceiro BLOQUEADA! Solicitante: ${effectiveCallerPhone} (ID: ${callerPatientId}), Busca: Nome="${cleanNome}", CPF="${cleanCpf}"`
        );
        return {
          success: false,
          message: `Por motivos de segurança, sigilo médico e privacidade (LGPD), você só pode consultar ou desmarcar agendamentos seus ou de dependentes diretamente vinculados ao seu cadastro. Terceiros não têm autorização para consultar nem desmarcar consultas de outros pacientes.`,
          data: { blockedThirdParty: true },
        };
      }

      targetPatients = allowedPatients;
    } else {
      // 2. Busca padrão pelo telefone do interlocutor (titular e seus dependentes vinculados)
      const patient = await findPatientByPhone(effectiveCallerPhone, clinicId);

      if (!patient) {
        return {
          success: false,
          message: `Nenhum paciente cadastrado encontrado para o telefone ${effectiveCallerPhone}.`,
        };
      }

      const relatedPatients = await prisma.patient.findMany({
        where: {
          ...(clinicId ? { clinicId } : {}),
          phone: { contains: last8 },
        },
        select: { id: true, name: true, phone: true, cpf: true, notes: true },
      });

      targetPatients = relatedPatients.length > 0 ? relatedPatients : [patient];
    }

    const patientIds = targetPatients.map((p) => p.id);

    // Buscar todos os agendamentos futuros para os pacientes localizados
    const appointments = await prisma.appointment.findMany({
      where: {
        patientId: { in: patientIds },
        startTime: { gte: now },
        status: { in: ['AGENDADO', 'CONFIRMADO', 'SCHEDULED', 'CONFIRMED'] },
      },
      orderBy: { startTime: 'asc' },
      include: {
        clinic: true,
        patient: true,
      },
    });

    if (appointments.length === 0) {
      const pNames = targetPatients.map((p) => p.name).join(', ');
      return {
        success: true,
        message: `Não foi encontrada nenhuma consulta futura agendada para ${pNames}.`,
        data: { patientName: pNames, hasAppointment: false },
      };
    }

    // Se houver múltiplas consultas futuras: listar opções limpas sem expor IDs técnicos
    if (appointments.length > 1) {
      const itemsList = appointments
        .map((a, idx) => {
          const dt = formatBRT(new Date(a.startTime));
          return `• Opção ${idx + 1}: ${dt} (${a.status})`;
        })
        .join('\n');

      return {
        success: true,
        message: `Encontrei as seguintes consultas agendadas para ${appointments[0].patient.name}:\n\n${itemsList}\n\nPor favor, informe qual dessas consultas você gostaria de desmarcar (ou se deseja desmarcar todas).`,
        data: {
          multiple: true,
          count: appointments.length,
          patientName: appointments[0].patient.name,
          dataFormatada: formatBRT(new Date(appointments[0].startTime)),
          status: appointments[0].status,
          appointments: appointments.map((a) => ({
            appointmentId: a.id,
            patientName: a.patient.name,
            startTime: a.startTime.toISOString(),
            dataFormatada: formatBRT(new Date(a.startTime)),
            status: a.status,
          })),
        },
      };
    }

    // Apenas 1 consulta futura encontrada (sem expor ID técnico na mensagem)
    const appointment = appointments[0];
    const dataFormatada = formatBRT(new Date(appointment.startTime));

    return {
      success: true,
      message: `Consulta encontrada para ${appointment.patient.name}:\n- Data: ${dataFormatada}\n- Status: ${appointment.status}\n- Profissional: ${appointment.clinic.doctorName || appointment.clinic.name}`,
      data: {
        appointmentId: appointment.id,
        patientName: appointment.patient.name,
        patientPhone: appointment.patient.phone,
        dataFormatada,
        startTime: appointment.startTime.toISOString(),
        endTime: appointment.endTime.toISOString(),
        status: appointment.status,
        specialty: appointment.clinic.specialty,
        clinicName: appointment.clinic.name,
      },
    };
  } catch (error: any) {
    console.error('Erro em buscarConsultaAtual:', error);
    return {
      success: false,
      message: `Erro ao buscar consulta: ${error.message}`,
    };
  }
}

/**
 * 2. BUSCAR HORÁRIOS DISPONÍVEIS NA GRADE
 */
export async function buscarHorariosDisponiveis(
  dataDesejada: string, // YYYY-MM-DD
  periodo: 'manha' | 'tarde' | 'noite' | 'qualquer' = 'qualquer',
  clinicId?: string,
  preloadedAppointments?: any[]
): Promise<ToolResult> {
  try {
    // Obter primeira clínica se não fornecida
    const clinic = clinicId
      ? await prisma.clinic.findUnique({ where: { id: clinicId } })
      : await prisma.clinic.findFirst();

    if (!clinic) {
      return { success: false, message: 'Consultório não encontrado no sistema.' };
    }

    // Interceptação e resolução de consultas por período relativo (ex: "semana que vem", "próxima semana")
    const lowerInput = (dataDesejada || '').toLowerCase().trim();
    if (
      lowerInput.includes('semana que vem') ||
      lowerInput.includes('proxima semana') ||
      lowerInput.includes('próxima semana') ||
      lowerInput.includes('esta semana')
    ) {
      const rel = lowerInput.includes('esta semana') ? 'esta_semana' : 'proxima_semana';
      const prox = await buscarProximosHorariosDisponiveis(clinicId, 2, periodo, rel);
      return {
        success: prox.success,
        message: prox.message,
        data: prox.data,
      };
    }

    // Data no fuso BRT
    const targetDateStart = parseBRT(dataDesejada.includes('T') ? dataDesejada : `${dataDesejada.trim()}T00:00:00`);
    if (isNaN(targetDateStart.getTime())) {
      return { success: false, message: 'Formato de data inválido. Use DD/MM/AA (ex: 25/09/26).' };
    }

    const year = targetDateStart.getFullYear();
    const month = String(targetDateStart.getMonth() + 1).padStart(2, '0');
    const day = String(targetDateStart.getDate()).padStart(2, '0');
    const cleanDateStr = `${year}-${month}-${day}`;

    const today = new Date();
    const todayISO = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;

    // 1. Data no passado
    if (cleanDateStr < todayISO) {
      return {
        success: true,
        message: 'A data solicitada já passou. Por favor, escolha uma data a partir de hoje.',
        data: { slots: [] },
      };
    }

    // Obter dia da semana em BRT (0 = Domingo, 1 = Segunda... 6 = Sábado)
    const dayOfWeek = targetDateStart.getDay().toString();

    let whRaw: any = clinic.workingHours;
    if (typeof whRaw === 'string') {
      try {
        whRaw = JSON.parse(whRaw);
      } catch {
        whRaw = null;
      }
    }
    const workingHoursConfig: any = (whRaw && typeof whRaw === 'object') ? whRaw : {};
    const metaAgenda: any = workingHoursConfig.meta || {};

    const selectedDaysList: string[] = (Array.isArray(metaAgenda.selectedDays) && metaAgenda.selectedDays.length > 0)
      ? metaAgenda.selectedDays.map(String)
      : ((Array.isArray(workingHoursConfig.selectedDays) && workingHoursConfig.selectedDays.length > 0)
        ? workingHoursConfig.selectedDays.map(String)
        : []);

    const scheduleStartDate: string = metaAgenda.scheduleStartDate || workingHoursConfig.scheduleStartDate || '';
    const scheduleEndDate: string = metaAgenda.scheduleEndDate || workingHoursConfig.scheduleEndDate || '';

    // Dados profissionais para comunicação humanizada e acolhedora
    const rawDocName = clinic.doctorName || clinic.name || '';
    const formattedDocName = formatDoctorHonorific(rawDocName);
    const docSpecialty = clinic.specialty ? ` (${clinic.specialty})` : '';
    const docDisplayName = `${formattedDocName}${docSpecialty}`;

    // GOVERNANÇA DA AGENDA MÉDICA: Apenas o médico/equipe humana define o período de abertura
    // Se o médico não cadastrou período ou dias de atendimento, a agenda está FECHADA para novos agendamentos
    const docArticle = formattedDocName.startsWith('Dra') ? 'da' : 'do';
    const docBy = formattedDocName.startsWith('Dra') ? 'pela' : 'pelo';

    if (!scheduleStartDate || !scheduleEndDate || selectedDaysList.length === 0) {
      return {
        success: true,
        message: `A agenda de consultas ${docArticle} ${docDisplayName} ainda não foi aberta para este período. Vamos adicionar você à nossa lista de espera prioritária para avisarmos assim que o responsável abrir novas vagas na grade!`,
        data: { slots: [] },
      };
    }

    if (scheduleStartDate && cleanDateStr < scheduleStartDate) {
      const [sy, sm, sd] = scheduleStartDate.split('-');
      return {
        success: true,
        message: `A agenda de atendimentos ${docArticle} ${docDisplayName} para este período tem início em ${sd}/${sm}/${sy}. A data solicitada (${cleanDateStr}) é anterior à abertura da grade. Vamos colocar você na nossa lista de espera prioritária para avisá-lo assim que novas vagas forem liberadas!`,
        data: { slots: [] },
      };
    }

    if (scheduleEndDate) {
      // Se a data final configurada pelo médico já passou, o período encerrou e o médico precisa abrir o próximo
      if (scheduleEndDate < todayISO) {
        const [ey, em, ed] = scheduleEndDate.split('-');
        return {
          success: true,
          message: `O período de agendamentos aberto ${docBy} ${docDisplayName} foi encerrado em ${ed}/${em}/${ey} e novas datas ainda não foram liberadas ${docBy} ${formattedDocName} no sistema. Vamos adicionar seu nome à nossa lista de espera prioritária para avisá-lo assim que o responsável abrir novas vagas no sistema!`,
          data: { slots: [] },
        };
      }

      // Se a data solicitada for além da data final deliberada pelo profissional
      if (cleanDateStr > scheduleEndDate) {
        const [ey, em, ed] = scheduleEndDate.split('-');
        return {
          success: true,
          message: `A agenda de atendimentos ${docArticle} ${docDisplayName} para este período está aberta até ${ed}/${em}/${ey}. Datas posteriores ainda não foram liberadas na grade ${docBy} ${formattedDocName}. Vamos adicionar você à nossa lista de espera prioritária para avisá-lo por aqui assim que novas vagas forem abertas pelo responsável!`,
          data: { slots: [] },
        };
      }
    }

    // BLOQUEIO RÁPIDO DE HORÁRIOS / FOLGAS / FERIADOS / CONGRESSOS
    const blockedDates: any[] = Array.isArray(metaAgenda.blockedDates) ? metaAgenda.blockedDates : [];
    const dateBlock = blockedDates.find((b: any) => b.date === cleanDateStr);
    if (dateBlock && (dateBlock.shift === 'ALL' || !dateBlock.shift)) {
      const [by, bm, bd] = cleanDateStr.split('-');
      return {
        success: true,
        message: `Nesta data (${bd}/${bm}/${by}), o(a) ${formattedDocName} não realizará atendimentos devido a: ${dateBlock.reason || 'bloqueio na agenda / compromisso profissional'}. Gostaria de verificar outro dia ou entrar na nossa lista de espera prioritária?`,
        data: { slots: [], isBlocked: true, blockReason: dateBlock.reason },
      };
    }

    // Determinar dias da semana atendidos: prioriza metaAgenda.selectedDays se houver, ou os dias com active: true em workingHoursConfig
    let activeDays: string[] = Array.isArray(selectedDaysList) ? selectedDaysList.map(String) : [];
    if (!activeDays || activeDays.length === 0) {
      activeDays = Object.keys(workingHoursConfig).filter((k) => workingHoursConfig[k]?.active).map(String);
    }
    if (activeDays.length === 0) {
      activeDays = ['1', '2', '3', '4', '5']; // Segunda a sexta por padrão
    }

    const diasNomes = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];
    if (!activeDays.includes(dayOfWeek)) {
      return {
        success: true,
        message: `O consultório não atende aos ${diasNomes[parseInt(dayOfWeek)]}s. Atendemos nos dias úteis (segunda a sexta).`,
        data: { slots: [] },
      };
    }

    let hasBreak = true;
    let startH = 8;
    let startM = 0;
    let endH = 17;
    let endM = 0;
    let bStart = metaAgenda.breakStartTime || '12:00';
    let bEnd = metaAgenda.breakEndTime || '13:00';

    if (workingHoursConfig && workingHoursConfig[dayOfWeek]) {
      const cfg = workingHoursConfig[dayOfWeek];
      if (cfg.active === false) {
        return {
          success: true,
          message: `O consultório não atende aos ${diasNomes[parseInt(dayOfWeek)]}s.`,
          data: { slots: [] },
        };
      }
      if (cfg.start) {
        const [sh, sm] = cfg.start.split(':').map(Number);
        startH = sh;
        startM = sm || 0;
      }
      if (cfg.end) {
        const [eh, em] = cfg.end.split(':').map(Number);
        endH = eh;
        endM = em || 0;
      }
      if (cfg.lunchStart && cfg.lunchEnd) {
        bStart = cfg.lunchStart;
        bEnd = cfg.lunchEnd;
      }
    } else {
      const wStart = metaAgenda.workStartTime || '08:00';
      const wEnd = metaAgenda.workEndTime || '17:00';
      bStart = metaAgenda.breakStartTime || '12:00';
      bEnd = metaAgenda.breakEndTime || '13:00';

      const [sh, sm] = wStart.split(':').map(Number);
      startH = sh;
      startM = sm || 0;
      const [eh, em] = wEnd.split(':').map(Number);
      endH = eh;
      endM = em || 0;
    }

    if (metaAgenda.breakEnabled !== undefined) {
      hasBreak = Boolean(metaAgenda.breakEnabled);
    }

    const [bsh, bsm] = bStart.split(':').map(Number);
    const [beh, bem] = bEnd.split(':').map(Number);
    const lunchStartMinutes = (bsh || 12) * 60 + (bsm || 0);
    const lunchEndMinutes = (beh || 13) * 60 + (bem || 0);

    const normDur = Number(metaAgenda.slotDurationMinutes || clinic.slotDurationMinutes) || 45;
    const retDur = Number(metaAgenda.returnSlotDurationMinutes) || 25;
    const returnSlotTimesList: string[] = Array.isArray(metaAgenda.returnSlotTimes)
      ? metaAgenda.returnSlotTimes
      : (Array.isArray(workingHoursConfig.returnSlotTimes) ? workingHoursConfig.returnSlotTimes : []);
    const returnSet = new Set(returnSlotTimesList);

    // Buscar agendamentos existentes no dia que NÃO estejam cancelados
    const startOfDay = parseBRT(`${cleanDateStr}T00:00:00`);
    const endOfDay = parseBRT(`${cleanDateStr}T23:59:59`);

    let existingAppointments = preloadedAppointments
      ? preloadedAppointments.filter((a) => {
          const st = new Date(a.startTime);
          const et = new Date(a.endTime);
          return st < endOfDay && et > startOfDay;
        })
      : await prisma.appointment.findMany({
          where: {
            clinicId: clinic.id,
            startTime: { lt: endOfDay },
            endTime: { gt: startOfDay },
            status: { notIn: ['CANCELADO', 'CANCELED'] },
          },
        });

    const now = new Date();
    let curMinutes = startH * 60 + startM;
    const endMinutes = endH * 60 + endM;
    const slots: string[] = [];

    while (curMinutes < endMinutes) {
      // Bloqueio por turno específico cadastrado pelo médico
      if (dateBlock && dateBlock.shift === 'MANHA' && curMinutes < 12 * 60) {
        curMinutes += 15;
        continue;
      }
      if (dateBlock && dateBlock.shift === 'TARDE' && curMinutes >= 12 * 60) {
        break;
      }

      // Pular intervalo se dentro do almoço
      if (hasBreak && curMinutes >= lunchStartMinutes && curMinutes < lunchEndMinutes) {
        curMinutes = lunchEndMinutes;
        continue;
      }

      const h = Math.floor(curMinutes / 60);
      const m = curMinutes % 60;
      const timeStr = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;

      const isReturn = returnSet.has(timeStr);
      const dur = isReturn ? retDur : normDur;

      // Se a consulta cruzaria com o início do intervalo
      if (hasBreak && curMinutes < lunchStartMinutes && curMinutes + dur > lunchStartMinutes) {
        curMinutes = lunchEndMinutes;
        continue;
      }

      // Se ultrapassar o encerramento do expediente
      if (curMinutes + dur > endMinutes) {
        break;
      }

      const slotStart = parseBRT(`${cleanDateStr}T${timeStr}:00`);
      const slotEnd = addMinutes(slotStart, dur);
      const isFutureSlot = isAfter(slotStart, now);

      // Verificar se não colide com agendamento existente
      const isOccupied = existingAppointments.some((appt) => {
        const apptStart = new Date(appt.startTime);
        const apptEnd = new Date(appt.endTime);
        const apptTimeStr = new Intl.DateTimeFormat('pt-BR', {
          timeZone: 'America/Sao_Paulo',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }).format(apptStart);

        // Ocupado se o horário coincide exatamente com o início de uma consulta ou se há sobreposição de horário
        return apptTimeStr === timeStr || (slotStart < apptEnd && slotEnd > apptStart);
      });

      // REGRA DE OURO: Horários de Retorno (isReturn) NÃO são oferecidos no WhatsApp.
      // São de uso exclusivo e restrito para acompanhamento interno pelo médico ou recepcionista.
      if (isFutureSlot && !isOccupied && !isReturn) {
        const hourInt = h;
        let matchesPeriod = true;
        if (periodo === 'manha' && hourInt >= 12) matchesPeriod = false;
        if (periodo === 'tarde' && (hourInt < 12 || hourInt >= 18)) matchesPeriod = false;
        if (periodo === 'noite' && hourInt < 18) matchesPeriod = false;

        if (matchesPeriod) {
          slots.push(timeStr);
        }
      }

      curMinutes += dur;
    }

    const dataExtenso = formatBRT(targetDateStart, true);

    if (slots.length === 0) {
      return {
        success: true,
        message: `Não encontramos horários livres disponíveis para ${dataExtenso}${periodo !== 'qualquer' ? ` no período da ${periodo}` : ''}.`,
        data: { date: dataDesejada, slots: [] },
      };
    }

    // Limitar sugestão inicial a no máximo 4 opções bem distribuídas para não poluir a tela do paciente
    const suggestedSlots = pickRepresentativeSlots(slots, 4);
    const extraCount = slots.length - suggestedSlots.length;
    const extraMsg = extraCount > 0 ? ` (e mais ${extraCount} horários disponíveis neste dia)` : '';

    return {
      success: true,
      message: `Horários disponíveis em ${dataExtenso} (${suggestedSlots.length} opções sugeridas):\n${suggestedSlots.join(', ')}${extraMsg}`,
      data: {
        date: dataDesejada,
        periodo,
        slots: suggestedSlots,
        allSlots: slots,
      },
    };
  } catch (error: any) {
    console.error('Erro em buscarHorariosDisponiveis:', error);
    return {
      success: false,
      message: `Erro ao buscar horários: ${error.message}`,
    };
  }
}

/**
 * 3. CANCELAR CONSULTA
 * Proteção de Segurança: Apenas o próprio paciente ou seu responsável direto podem desmarcar.
 * Terceiros NUNCA podem desmarcar consultas de outros pacientes!
 */
export async function cancelarConsulta(
  agendamentoId: string,
  motivo?: string,
  callerPhone?: string,
  callerPatientId?: string
): Promise<ToolResult> {
  try {
    const appointment = await prisma.appointment.findUnique({
      where: { id: agendamentoId },
      include: { clinic: true, patient: true },
    });

    if (!appointment) {
      return { success: false, message: 'Agendamento não encontrado.' };
    }

    if (appointment.status === 'CANCELADO' || appointment.status === 'CANCELED') {
      return { success: true, message: 'Esta consulta já estava cancelada.' };
    }

    // PROTEÇÃO CRÍTICA DE SEGURANÇA:
    // Apenas o próprio paciente ou o responsável por dependentes diretamente vinculados podem desmarcar a consulta.
    // Terceiros NUNCA podem desmarcar consultas de outros pacientes!
    if (callerPhone || callerPatientId) {
      const authCheck = await isPatientOrDependentOfCaller(
        appointment.patient,
        callerPhone || '',
        callerPatientId,
        appointment.clinicId
      );

      if (!authCheck.isAllowed) {
        console.warn(
          `🚨 [Segurança] Tentativa de desmarcação de consulta por terceiro BLOQUEADA! Solicitante: ${callerPhone} (ID: ${callerPatientId}), Paciente da consulta: ${appointment.patient.name} (ID: ${appointment.patient.id})`
        );
        return {
          success: false,
          message: `Ação não permitida: Apenas o próprio paciente (${appointment.patient.name}) ou o responsável por dependentes diretamente vinculados ao seu cadastro podem desmarcar esta consulta. Terceiros não têm autorização para desmarcar consultas de outros pacientes.`,
          data: { blockedThirdParty: true },
        };
      }
    }

    // Verificar antecedência mínima
    const now = new Date();
    const minCancelHours = appointment.clinic.minCancelHours || 2;
    const hoursDifference = (new Date(appointment.startTime).getTime() - now.getTime()) / (1000 * 60 * 60);

    if (hoursDifference < minCancelHours && hoursDifference > 0) {
      return {
        success: false,
        message: `O cancelamento automático só pode ser feito com pelo menos ${minCancelHours} horas de antecedência. Entre em contato diretamente com o consultório.`,
      };
    }

    // Atualizar status para CANCELADO
    const updated = await prisma.appointment.update({
      where: { id: agendamentoId },
      data: {
        status: 'CANCELADO',
        notes: motivo ? `Cancelado via WhatsApp IA. Motivo: ${motivo}` : 'Cancelado via WhatsApp IA.',
      },
    });

    // Notificar automaticamente o 1º paciente da Fila de Espera sobre a vaga liberada
    try {
      await notifyFirstInWaitlistForVacatedSlot({
        startTime: appointment.startTime,
        endTime: appointment.endTime,
      });
    } catch (waitErr) {
      console.warn('⚠️ [Waitlist] Erro ao notificar fila no cancelamento:', waitErr);
    }

    const dataFormatada = formatBRTShort(new Date(appointment.startTime));

    // Registrar no feed de Ações da Automação
    logAutomationAction({
      type: 'CANCELAMENTO',
      title: 'Consulta Desmarcada',
      description: `Consulta de ${appointment.patient.name} marcada para ${dataFormatada} foi desmarcada via WhatsApp. Motivo: ${motivo || 'Aviso prévio do paciente'}.`,
      patientName: appointment.patient.name,
      patientPhone: appointment.patient.phone,
      patientCpf: appointment.patient.cpf,
      appointmentDate: dataFormatada.split(' às')[0]?.trim(),
      slotTime: dataFormatada.split(' às')[1]?.trim(),
      origin: 'WHATSAPP_SOFIA',
    }).catch(() => {});

    // ITEM PÉTREO: Notificação formal de desmarcação enviada pela Sofia para o WhatsApp do paciente
    try {
      if (appointment.patient?.phone) {
        await notifyPatientAppointmentCancelled({
          appointmentId: appointment.id,
          patientId: appointment.patient.id,
          patientName: appointment.patient.name,
          patientPhone: appointment.patient.phone,
          startTime: appointment.startTime,
          clinicId: appointment.clinicId,
          reason: motivo || 'Aviso prévio do paciente',
          origin: 'WHATSAPP_SOFIA',
        });
      }
    } catch (noticeErr) {
      console.warn('⚠️ [Aviso Desmarcação] Falha ao disparar notificação formal de cancelamento:', noticeErr);
    }

    return {
      success: true,
      message: `Consulta de ${appointment.patient.name} marcada para ${dataFormatada} foi CANCELADA com sucesso.`,
      data: {
        appointmentId: updated.id,
        status: updated.status,
        patientName: appointment.patient.name,
      },
    };
  } catch (error: any) {
    console.error('Erro em cancelarConsulta:', error);
    return {
      success: false,
      message: `Erro ao cancelar consulta: ${error.message}`,
    };
  }
}

/**
 * 4. CONFIRMAR REMARCAÇÃO DE CONSULTA
 * Proteção de Segurança: Apenas o próprio paciente ou seu responsável direto podem remarcar.
 * Terceiros NUNCA podem remarcar consultas de outros pacientes!
 */
export async function confirmarRemarcacao(
  agendamentoId: string,
  novaDataHora: string, // YYYY-MM-DD HH:mm ou ISO ou DD/MM/YYYY HH:mm
  callerPhone?: string,
  callerPatientId?: string
): Promise<ToolResult> {
  try {
    let oldAppointment = null;
    let patient = null;

    if (agendamentoId) {
      oldAppointment = await prisma.appointment.findUnique({
        where: { id: agendamentoId },
        include: { clinic: true, patient: true },
      });
    }

    if (oldAppointment) {
      patient = oldAppointment.patient;

      // PROTEÇÃO CRÍTICA DE SEGURANÇA:
      // Apenas o próprio paciente ou responsável por dependente podem remarcar. Terceiros são bloqueados!
      if (callerPhone || callerPatientId) {
        const authCheck = await isPatientOrDependentOfCaller(
          patient,
          callerPhone || '',
          callerPatientId,
          oldAppointment.clinicId
        );

        if (!authCheck.isAllowed) {
          console.warn(
            `🚨 [Segurança] Tentativa de remarcação de terceiro BLOQUEADA! Solicitante: ${callerPhone} (ID: ${callerPatientId}), Paciente da consulta: ${patient.name} (ID: ${patient.id})`
          );
          return {
            success: false,
            message: `Ação não permitida: Apenas o próprio paciente (${patient.name}) ou o responsável por dependentes diretamente vinculados podem remarcar esta consulta. Terceiros não têm autorização para alterar consultas de outros pacientes.`,
            data: { blockedThirdParty: true },
          };
        }
      }
    } else if (callerPhone) {
      patient = await findPatientByPhone(callerPhone);
    }

    if (!patient) {
      return { success: false, message: 'Agendamento original não encontrado.' };
    }

    const clinic = oldAppointment?.clinic || (await prisma.clinic.findFirst());
    if (!clinic) {
      return { success: false, message: 'Consultório não encontrado no sistema.' };
    }

    // Converter novaDataHora para Date no fuso BRT (UTC-3)
    const newStart = parseBRT(novaDataHora);

    if (isNaN(newStart.getTime())) {
      return {
        success: false,
        message: 'Formato da nova data/hora inválido. Forneça no formato YYYY-MM-DD HH:mm (ex: 2026-09-15 14:00).',
      };
    }

    const slotDuration = clinic.slotDurationMinutes || 30;
    const newEnd = addMinutes(newStart, slotDuration);

    // Verificar se novo horário colide com algum outro agendamento ativo de outro paciente
    const conflict = await prisma.appointment.findFirst({
      where: {
        clinicId: clinic.id,
        patientId: { not: patient.id },
        status: { notIn: ['CANCELADO', 'CANCELED', 'REMARCADO'] },
        startTime: { lt: newEnd },
        endTime: { gt: newStart },
      },
    });

    if (conflict) {
      return {
        success: false,
        message: 'Desculpe, o novo horário escolhido acabou de ser ocupado. Por favor, consulte os horários livres novamente.',
      };
    }

    const dataFormatada = formatBRT(newStart, true);
    const dataShortFormatada = formatBRTShort(newStart);

    // 1. Atualizar TODOS os agendamentos anteriores do paciente ativos para REMARCADO
    await prisma.appointment.updateMany({
      where: {
        patientId: patient.id,
        status: { in: ['AGENDADO', 'CONFIRMADO', 'SCHEDULED', 'CONFIRMED'] },
      },
      data: {
        status: 'REMARCADO',
        notes: `Remarcado para ${dataShortFormatada}`,
      },
    });

    // 2. Criar novo agendamento com status AGENDADO
    const newAppointment = await prisma.appointment.create({
      data: {
        clinicId: clinic.id,
        patientId: patient.id,
        startTime: newStart,
        endTime: newEnd,
        status: 'AGENDADO',
        notes: oldAppointment
          ? `Remarcado a partir do agendamento anterior #${oldAppointment.id.slice(0, 8)}`
          : 'Agendado via WhatsApp IA',
      },
    });

    // 3. Notificar automaticamente o 1º paciente da Fila de Espera para a lacuna aberta pela remarcação
    if (oldAppointment?.startTime) {
      try {
        await notifyFirstInWaitlistForVacatedSlot({
          startTime: oldAppointment.startTime,
          endTime: oldAppointment.endTime,
        });
      } catch (waitErr) {
        console.warn('⚠️ [Waitlist] Erro ao notificar fila na remarcação:', waitErr);
      }
    }

    // Registrar no feed de Ações da Automação
    logAutomationAction({
      type: 'REMARCACAO',
      title: 'Consulta Remarcada',
      description: `Consulta de ${patient.name} remarcada para ${dataFormatada}.`,
      patientName: patient.name,
      patientPhone: patient.phone,
      patientCpf: patient.cpf,
      appointmentDate: dataShortFormatada.split(' às')[0]?.trim(),
      slotTime: dataShortFormatada.split(' às')[1]?.trim(),
      origin: 'WHATSAPP_SOFIA',
    }).catch(() => {});

    return {
      success: true,
      message: `Consulta confirmada com sucesso! Nova consulta agendada para ${dataFormatada} com ${clinic.name}.`,
      data: {
        newAppointmentId: newAppointment.id,
        oldAppointmentId: oldAppointment?.id,
        patientName: patient.name,
        newStartTime: newStart.toISOString(),
        newEndTime: newEnd.toISOString(),
        status: 'AGENDADO',
      },
    };
  } catch (error: any) {
    console.error('Erro em confirmarRemarcacao:', error);
    return {
      success: false,
      message: `Erro ao confirmar remarcação: ${error.message}`,
    };
  }
}

/**
 * 5. BUSCAR PRÓXIMOS DIAS E HORÁRIOS DISPONÍVEIS NA GRADE COM SUPORTE A PERÍODO RELATIVO E TURNO
 */
export async function buscarProximosHorariosDisponiveis(
  clinicId?: string,
  diasDesejados: number = 2,
  periodo: 'manha' | 'tarde' | 'noite' | 'qualquer' = 'qualquer',
  periodoRelativo?: 'proxima_semana' | 'esta_semana' | 'amanha' | 'qualquer' | string
): Promise<{
  success: boolean;
  message: string;
  data: {
    days: Array<{
      dateISO: string;
      formattedDate: string;
      slots: string[];
    }>;
    formattedText: string;
  };
}> {
  try {
    const clinic = clinicId
      ? await prisma.clinic.findUnique({ where: { id: clinicId } })
      : await prisma.clinic.findFirst();

    if (!clinic) {
      return {
        success: false,
        message: 'Clínica não encontrada.',
        data: { days: [], formattedText: '' },
      };
    }

    const now = new Date();
    const todayISO = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    let whConfig: any = {};
    try {
      whConfig = typeof clinic.workingHours === 'string' ? JSON.parse(clinic.workingHours) : clinic.workingHours;
    } catch {}

    const meta = whConfig?.meta;

    // Dados profissionais para comunicação humanizada e acolhedora
    const rawDocName = clinic.doctorName || clinic.name || '';
    const formattedDocName = formatDoctorHonorific(rawDocName);
    const docSpecialty = clinic.specialty ? ` (${clinic.specialty})` : '';
    const docDisplayName = `${formattedDocName}${docSpecialty}`;
    const docArticle = formattedDocName.startsWith('Dra') ? 'da' : 'do';
    const docBy = formattedDocName.startsWith('Dra') ? 'pela' : 'pelo';

    // Determinar data inicial e limite de dias a varrer com base no período relativo
    let checkDate = new Date(now);
    let maxLookaheadDays = 60;
    const relLower = (periodoRelativo || '').toLowerCase().trim();

    if (relLower === 'proxima_semana' || relLower.includes('proxima') || relLower.includes('próxima')) {
      const dow = now.getDay(); // 0 domingo, 1 segunda, ..., 6 sábado
      const daysUntilNextMonday = ((1 - dow + 7) % 7) || 7;
      checkDate.setDate(now.getDate() + daysUntilNextMonday);
      // Próxima semana: varre segunda a domingo (7 dias)
      maxLookaheadDays = 7;
    } else if (relLower === 'esta_semana' || relLower.includes('esta_semana') || relLower.includes('esta semana')) {
      const dow = now.getDay();
      const daysRemaining = dow === 0 ? 0 : 7 - dow;
      maxLookaheadDays = Math.max(1, daysRemaining);
    } else if (relLower === 'amanha' || relLower.includes('amanha') || relLower.includes('amanhã')) {
      checkDate.setDate(now.getDate() + 1);
      maxLookaheadDays = 1;
    }

    const checkDateISO = `${checkDate.getFullYear()}-${String(checkDate.getMonth() + 1).padStart(2, '0')}-${String(checkDate.getDate()).padStart(2, '0')}`;

    // Se o médico configurou uma data final e ela é anterior à data em que a busca começa
    if (meta?.scheduleEndDate && meta.scheduleEndDate < checkDateISO) {
      const [ey, em, ed] = meta.scheduleEndDate.split('-');
      const shiftDesc = periodo !== 'qualquer' ? ` no período da ${periodo}` : '';
      const relDesc = relLower.includes('proxima') || relLower.includes('próxima')
        ? ' para a próxima semana'
        : (relLower.includes('esta') ? ' para esta semana' : '');
      return {
        success: true,
        message: `A agenda ${docArticle} ${docDisplayName} está aberta apenas até ${ed}/${em}/${ey}. As datas posteriores${relDesc}${shiftDesc} ainda não foram liberadas ${docBy} ${formattedDocName}. Encaminhe obrigatoriamente para a Lista de Espera prioritária (sem sugerir opções alternativas).`,
        data: {
          days: [],
          formattedText: `No momento, a agenda ${docArticle} ${docDisplayName} está aberta até ${ed}/${em}/${ey}, e as datas posteriores${relDesc}${shiftDesc} ainda não foram liberadas. Vou adicionar você à nossa lista de espera prioritária para avisá-lo assim que novas datas forem abertas!`,
        },
      };
    }

    const futureLimit = meta?.scheduleEndDate
      ? new Date(parseBRT(`${meta.scheduleEndDate}T23:59:59`))
      : new Date(now.getTime() + 60 * 24 * 60 * 60 * 1000);

    const allAppointments = await prisma.appointment.findMany({
      where: {
        clinicId: clinic.id,
        startTime: { gte: checkDate, lte: futureLimit },
        status: { notIn: ['CANCELADO', 'CANCELED'] },
      },
    });

    const daysWithSlots: Array<{
      dateISO: string;
      formattedDate: string;
      slots: string[];
    }> = [];

    for (let i = 0; i < maxLookaheadDays; i++) {
      if (daysWithSlots.length >= diasDesejados) break;

      const year = checkDate.getFullYear();
      const month = String(checkDate.getMonth() + 1).padStart(2, '0');
      const day = String(checkDate.getDate()).padStart(2, '0');
      const dateISO = `${year}-${month}-${day}`;

      if (meta?.scheduleEndDate && dateISO > meta.scheduleEndDate) {
        break; // Respeita estritamente o limite de data deliberado pelo médico
      }

      const res = await buscarHorariosDisponiveis(dateISO, periodo, clinic.id, allAppointments);
      const rawSlots = (res.data?.allSlots && Array.isArray(res.data.allSlots) && res.data.allSlots.length > 0)
        ? res.data.allSlots
        : (res.data?.slots || []);

      if (res.success && rawSlots.length > 0) {
        const formattedDate = checkDate.toLocaleDateString('pt-BR', {
          weekday: 'long',
          day: '2-digit',
          month: '2-digit',
        });
        const capFormattedDate = formattedDate.charAt(0).toUpperCase() + formattedDate.slice(1);

        daysWithSlots.push({
          dateISO,
          formattedDate: capFormattedDate,
          slots: rawSlots,
        });
      }

      checkDate.setDate(checkDate.getDate() + 1);
    }

    if (daysWithSlots.length === 0) {
      const shiftDesc = periodo !== 'qualquer' ? ` no período da ${periodo}` : '';
      const relDesc = relLower.includes('proxima') || relLower.includes('próxima')
        ? ' para a próxima semana'
        : (relLower.includes('esta') ? ' para esta semana' : ' nos próximos dias');
      const dataLimiteTexto = meta?.scheduleEndDate
        ? ` até ${meta.scheduleEndDate.split('-').reverse().join('/')}`
        : '';

      return {
        success: true,
        message: `Não há horários disponíveis${relDesc}${shiftDesc}${dataLimiteTexto}. Encaminhe obrigatoriamente para a Lista de Espera prioritária (sem sugerir opções alternativas).`,
        data: {
          days: [],
          formattedText: `No momento, não há horários disponíveis na agenda ${docArticle} ${docDisplayName}${relDesc}${shiftDesc}${dataLimiteTexto}. Vou adicionar você à nossa lista de espera prioritária para avisá-lo caso surja uma desistência ou assim que novas datas forem liberadas!`,
        },
      };
    }

    // REGRA DE OURO: LIMITAR RIGOROSAMENTE A NO MÁXIMO 3 A 4 HORÁRIOS NO TOTAL GERAL
    const cappedDays: Array<{
      dateISO: string;
      formattedDate: string;
      slots: string[];
    }> = [];

    let remainingQuota = 4;
    const numDays = daysWithSlots.length;
    for (let idx = 0; idx < numDays; idx++) {
      const d = daysWithSlots[idx];
      const daysLeft = numDays - idx;
      const maxForThisDay = Math.min(d.slots.length, Math.max(1, Math.floor(remainingQuota / daysLeft)));
      const selected = pickRepresentativeSlots(d.slots, maxForThisDay);
      remainingQuota -= selected.length;
      cappedDays.push({
        dateISO: d.dateISO,
        formattedDate: d.formattedDate,
        slots: selected,
      });
      if (remainingQuota <= 0) break;
    }

    // Alerta de contexto temporal para a IA não chamar datas distantes de "próxima semana"
    const firstDayISO = cappedDays[0].dateISO;
    const firstDateObj = parseBRT(`${firstDayISO}T00:00:00`);
    const diffDays = Math.round((firstDateObj.getTime() - now.getTime()) / (1000 * 60 * 60 * 24));
    let temporalWarning = '';
    if (diffDays > 7 || firstDateObj.getMonth() !== now.getMonth()) {
      const monthNames = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
      const mName = monthNames[firstDateObj.getMonth()];
      temporalWarning = ` IMPORTANTE: A primeira data localizada é ${cappedDays[0].formattedDate} (${mName}), que é posterior à semana que vem. Ao falar com o paciente, informe com clareza o dia e mês (${mName}), NUNCA chame essa data de "próxima semana".`;
    }

    const lines: string[] = [];
    for (const d of cappedDays) {
      lines.push(`📅 *${d.formattedDate}:*\n• ${d.slots.join(', ')}`);
    }

    return {
      success: true,
      message: `Próximos horários localizados com sucesso. Apresente no máximo estes ${cappedDays.reduce((acc, c) => acc + c.slots.length, 0)} horários selecionados.${temporalWarning}`,
      data: {
        days: cappedDays,
        formattedText: lines.join('\n\n'),
      },
    };
  } catch (error: any) {
    console.error('Erro em buscarProximosHorariosDisponiveis:', error);
    return {
      success: false,
      message: `Erro: ${error.message}`,
      data: { days: [], formattedText: '' },
    };
  }
}

/**
 * Verifica se a agenda do profissional possui pelo menos uma vaga livre disponível em todo o período aberto
 */
export async function verificarAgendaTemHorariosDisponiveis(clinicId?: string): Promise<{
  hasSlots: boolean;
  sampleDate?: string;
  sampleSlots?: string[];
}> {
  try {
    const clinic = clinicId
      ? await prisma.clinic.findUnique({ where: { id: clinicId } })
      : await prisma.clinic.findFirst();

    if (!clinic) return { hasSlots: false };

    let whConfig: any = {};
    try {
      whConfig = typeof clinic.workingHours === 'string' ? JSON.parse(clinic.workingHours) : clinic.workingHours;
    } catch {
      return { hasSlots: false };
    }

    const meta = whConfig?.meta;
    const selectedDaysList: string[] = Array.isArray(meta?.selectedDays)
      ? meta.selectedDays
      : (Array.isArray(whConfig?.selectedDays) ? whConfig.selectedDays : []);

    if (!meta?.scheduleStartDate || !meta?.scheduleEndDate || selectedDaysList.length === 0) {
      return { hasSlots: false };
    }

    const now = new Date();
    const todayISO = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    // A verificação deve iniciar na data de hoje ou no início do período configurado
    const startDateStr = todayISO > meta.scheduleStartDate ? todayISO : meta.scheduleStartDate;
    const endDateStr = meta.scheduleEndDate;

    if (startDateStr > endDateStr) {
      return { hasSlots: false };
    }

    const [sy, sm, sd] = startDateStr.split('-').map(Number);
    const [ey, em, ed] = endDateStr.split('-').map(Number);
    const curDate = new Date(sy, sm - 1, sd);
    const endDate = new Date(ey, em - 1, ed);

    let daysChecked = 0;
    while (curDate <= endDate && daysChecked < 90) {
      const y = curDate.getFullYear();
      const m = String(curDate.getMonth() + 1).padStart(2, '0');
      const d = String(curDate.getDate()).padStart(2, '0');
      const dateISO = `${y}-${m}-${d}`;
      const dow = curDate.getDay().toString();

      if (selectedDaysList.includes(dow)) {
        const res = await buscarHorariosDisponiveis(dateISO, 'qualquer', clinic.id);
        if (res.success && res.data?.slots && res.data.slots.length > 0) {
          return {
            hasSlots: true,
            sampleDate: dateISO,
            sampleSlots: res.data.slots,
          };
        }
      }

      curDate.setDate(curDate.getDate() + 1);
      daysChecked++;
    }

    return { hasSlots: false };
  } catch (err) {
    console.warn('⚠️ [verificarAgendaTemHorariosDisponiveis] Erro ao verificar agenda:', err);
    return { hasSlots: false };
  }
}

/**
 * 6. CRIAR NOVO AGENDAMENTO DE CONSULTA
 */
export async function criarNovoAgendamento(
  patientId: string,
  novaDataHora: string, // YYYY-MM-DD HH:mm
  clinicId?: string,
  beneficiarioNome?: string,
  beneficiarioNascimento?: string,
  beneficiarioCep?: string,
  beneficiarioTelefone?: string,
  beneficiarioCpf?: string
): Promise<ToolResult> {
  try {
    const patient = await prisma.patient.findUnique({
      where: { id: patientId },
    });

    if (!patient) {
      return { success: false, message: 'Paciente titular não encontrado para realizar o agendamento.' };
    }

    const clinic = clinicId
      ? await prisma.clinic.findUnique({ where: { id: clinicId } })
      : await prisma.clinic.findFirst();

    if (!clinic) {
      return { success: false, message: 'Consultório não encontrado no sistema.' };
    }

    const newStart = parseBRT(novaDataHora);
    if (isNaN(newStart.getTime())) {
      return {
        success: false,
        message: 'Formato da data/hora inválido. Use AAAA-MM-DD HH:mm (ex: 2026-09-25 14:00).',
      };
    }

    const slotDuration = clinic.slotDurationMinutes || 30;
    const newEnd = addMinutes(newStart, slotDuration);

    // Verificar se o horário solicitado está dentro dos dias e período da agenda deliberada pelo profissional
    if (clinic.workingHours) {
      try {
        const whConfig = typeof clinic.workingHours === 'string' ? JSON.parse(clinic.workingHours) : clinic.workingHours;
        const meta = whConfig?.meta;
        const selectedDaysList: string[] = Array.isArray(meta?.selectedDays)
          ? meta.selectedDays
          : (Array.isArray(whConfig?.selectedDays) ? whConfig.selectedDays : []);

        let activeDays: string[] = selectedDaysList;
        if (!activeDays || activeDays.length === 0) {
          activeDays = Object.keys(whConfig).filter((k) => whConfig[k]?.active);
        }
        if (activeDays.length === 0) {
          activeDays = ['1', '2', '3', '4', '5'];
        }

        const year = newStart.getFullYear();
        const month = String(newStart.getMonth() + 1).padStart(2, '0');
        const day = String(newStart.getDate()).padStart(2, '0');
        const dateISO = `${year}-${month}-${day}`;
        const dow = newStart.getDay().toString();

        if (meta?.scheduleStartDate && dateISO < meta.scheduleStartDate) {
          return {
            success: false,
            message: `A data desejada é anterior à abertura da agenda do profissional (${meta.scheduleStartDate}).`,
          };
        }
        if (meta?.scheduleEndDate && dateISO > meta.scheduleEndDate) {
          return {
            success: false,
            message: `A agenda do profissional para este período está aberta até ${meta.scheduleEndDate}.`,
          };
        }
        if (!activeDays.includes(dow)) {
          return {
            success: false,
            message: 'O profissional não atende neste dia da semana.',
          };
        }

        // REGRA DE BLOQUEIO DE DATAS / FOLGAS / FERIADOS
        const blockedDatesList: any[] = Array.isArray(meta?.blockedDates) ? meta.blockedDates : [];
        const activeBlock = blockedDatesList.find((b: any) => b.date === dateISO);
        if (activeBlock) {
          const reqHour = newStart.getHours();
          if (activeBlock.shift === 'ALL' || !activeBlock.shift) {
            return {
              success: false,
              message: `A agenda do profissional está bloqueada nesta data (${dateISO}) para: ${activeBlock.reason || 'Compromisso / Folga'}.`,
            };
          }
          if (activeBlock.shift === 'MANHA' && reqHour < 12) {
            return {
              success: false,
              message: `O turno da manhã está bloqueado nesta data para: ${activeBlock.reason || 'Compromisso'}.`,
            };
          }
          if (activeBlock.shift === 'TARDE' && reqHour >= 12) {
            return {
              success: false,
              message: `O turno da tarde está bloqueado nesta data para: ${activeBlock.reason || 'Compromisso'}.`,
            };
          }
        }

        // REGRA DE RETORNO: Bloquear agendamento de horários de retorno via WhatsApp
        const returnSlotTimesList: string[] = Array.isArray(meta?.returnSlotTimes) ? meta.returnSlotTimes : [];
        const requestedTimeStr = new Intl.DateTimeFormat('pt-BR', {
          timeZone: 'America/Sao_Paulo',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }).format(newStart);

        if (returnSlotTimesList.includes(requestedTimeStr)) {
          return {
            success: false,
            message: `O horário das ${requestedTimeStr} é reservado exclusivamente para consultas de retorno de pacientes em acompanhamento. Por favor, escolha outro horário disponível para nova consulta.`,
          };
        }
      } catch (e) {
        // Ignora erro de parsing
      }
    }

    // Verificar colisão de horários
    const conflict = await prisma.appointment.findFirst({
      where: {
        clinicId: clinic.id,
        status: { notIn: ['CANCELADO', 'CANCELED'] },
        startTime: { lt: newEnd },
        endTime: { gt: newStart },
      },
    });

    if (conflict) {
      return {
        success: false,
        message: 'Desculpe, este horário acabou de ser ocupado. Por favor, escolha outro horário.',
      };
    }

    // GESTÃO CADASTRO DO PACIENTE: Vincular ao paciente real (titular ou terceiro)
    let targetPatient = patient;
    let notes = 'Agendado via WhatsApp Bot (1º Contato)';

    if (beneficiarioNome && beneficiarioNome.trim().toLowerCase() !== patient.name.trim().toLowerCase()) {
      const cleanBeneficiario = beneficiarioNome.trim();
      let beneficiary = await prisma.patient.findFirst({
        where: {
          clinicId: clinic.id,
          name: { equals: cleanBeneficiario, mode: 'insensitive' },
        },
      });

      if (!beneficiary) {
        // Gerar telefone identificador seguro com sufixo caso compartilhe o telefone do titular
        const basePhone = patient.phone.split('-')[0];
        let candidatePhone = basePhone;
        let suffix = 2;
        while (await prisma.patient.findFirst({ where: { clinicId: clinic.id, phone: candidatePhone } })) {
          candidatePhone = `${basePhone}-${suffix}`;
          suffix++;
        }

        beneficiary = await prisma.patient.create({
          data: {
            clinicId: clinic.id,
            name: cleanBeneficiario,
            phone: beneficiarioTelefone ? beneficiarioTelefone.replace(/\D/g, '') : candidatePhone,
            cpf: beneficiarioCpf ? beneficiarioCpf.trim() : null,
            birthDate: beneficiarioNascimento ? beneficiarioNascimento.trim() : null,
            cep: beneficiarioCep ? beneficiarioCep.trim() : null,
            notes: `Cadastrado via WhatsApp por titular: ${patient.name} (${patient.phone})`,
          },
        });
      } else {
        const updateData: any = {};
        if (beneficiarioCpf && !beneficiary.cpf) updateData.cpf = beneficiarioCpf.trim();
        if (beneficiarioNascimento) updateData.birthDate = beneficiarioNascimento.trim();
        if (beneficiarioCep) updateData.cep = beneficiarioCep.trim();

        if (Object.keys(updateData).length > 0) {
          beneficiary = await prisma.patient.update({
            where: { id: beneficiary.id },
            data: updateData,
          });
        }
      }

      targetPatient = beneficiary;
      notes = `Agendamento para: ${cleanBeneficiario} (Titular WhatsApp: ${patient.name})`;
    } else {
      // Agendamento para o próprio titular
      const updateData: any = {};
      if (beneficiarioCpf && !patient.cpf) updateData.cpf = beneficiarioCpf.trim();
      if (beneficiarioNascimento) updateData.birthDate = beneficiarioNascimento.trim();
      if (beneficiarioCep) updateData.cep = beneficiarioCep.trim();

      if (Object.keys(updateData).length > 0) {
        targetPatient = await prisma.patient.update({
          where: { id: patient.id },
          data: updateData,
        });
      }
    }

    // REGRA DE CADASTRO OBRIGATÓRIO: Apenas Nome completo e (CPF ou Telefone)
    // CEP e Data de Nascimento NÃO são mais exigidos no atendimento via WhatsApp!
    if (!targetPatient.name || targetPatient.name === 'Paciente' || targetPatient.name === 'Titular WhatsApp') {
      return {
        success: false,
        message: `Para registrar a consulta, precisamos do Nome completo e CPF do paciente que será atendido. Por favor, confirme esses dados antes de finalizar o agendamento.`,
        data: {
          needsRegistration: true,
          patientName: targetPatient.name,
          missingFields: ['nome', 'cpf'],
        },
      };
    }

    const newAppointment = await prisma.appointment.create({
      data: {
        clinicId: clinic.id,
        patientId: targetPatient.id, // VINCULADO DIRETAMENTE AO PACIENTE DA CONSULTA!
        startTime: newStart,
        endTime: newEnd,
        status: 'AGENDADO',
        notes,
      },
    });

    // Se o paciente estava na Fila de Espera (AGUARDANDO ou NOTIFICADO), atualizar para AGENDADO
    try {
      const pAny = prisma as any;
      if (pAny.waitlist) {
        const rawTargetPhone = (targetPatient.phone || '').split('-')[0].replace(/\D/g, '');
        const rawTitularPhone = (patient.phone || '').split('-')[0].replace(/\D/g, '');
        const cleanTargetPhone = rawTargetPhone.slice(-8);
        const cleanTitularPhone = rawTitularPhone.slice(-8);

        // 1. Prioridade máxima: buscar pelo nome do paciente ou ID do paciente que passará pela consulta
        let waitlistEntry = await pAny.waitlist.findFirst({
          where: {
            clinicId: clinic.id,
            status: { in: ['NOTIFICADO', 'AGUARDANDO'] },
            OR: [
              ...(targetPatient.id ? [{ patientId: targetPatient.id }] : []),
              { patientName: { equals: targetPatient.name.trim(), mode: 'insensitive' } },
              { patientName: { contains: targetPatient.name.trim(), mode: 'insensitive' } },
            ],
          },
          orderBy: [
            { status: 'desc' }, // NOTIFICADO vem antes de AGUARDANDO
            { createdAt: 'desc' },
          ],
        });

        // 2. Se não encontrou por nome/ID, busca pelos telefones limpos (sem sufixos -2, -3)
        if (!waitlistEntry && (cleanTargetPhone || cleanTitularPhone)) {
          waitlistEntry = await pAny.waitlist.findFirst({
            where: {
              clinicId: clinic.id,
              status: { in: ['NOTIFICADO', 'AGUARDANDO'] },
              OR: [
                ...(cleanTargetPhone ? [{ patientPhone: { contains: cleanTargetPhone } }] : []),
                ...(cleanTitularPhone ? [{ patientPhone: { contains: cleanTitularPhone } }] : []),
              ],
            },
            orderBy: [
              { status: 'desc' },
              { createdAt: 'desc' },
            ],
          });
        }

        if (waitlistEntry) {
          const dateDisp = formatBRTShort(newStart);
          await updateWaitlistEntry(waitlistEntry.id, {
            status: 'AGENDADO',
            offeredSlot: {
              startTime: newStart.toISOString(),
              endTime: newEnd.toISOString(),
              dateDisplay: dateDisp.split(' às')[0],
              timeDisplay: dateDisp.split(' às')[1]?.trim() || '',
            },
            notes: `${waitlistEntry.notes || ''} [Consulta Agendada: ${dateDisp}]`.trim(),
          });
          console.log(`✅ [Fila de Espera] Card do paciente ${targetPatient.name} (ID: ${waitlistEntry.id}) evoluído para AGENDADO na fila de espera.`);
        }
      }
    } catch (waitlistSyncErr) {
      console.warn('⚠️ [Fila de Espera] Aviso ao evoluir status na fila de espera:', waitlistSyncErr);
    }

    const dataFormatada = formatBRT(newStart, true);
    const dataShortFormatada = formatBRTShort(newStart);

    // Registrar no feed de Ações da Automação
    logAutomationAction({
      type: 'AGENDAMENTO',
      title: 'Agendamento Realizado',
      description: `Consulta agendada para ${targetPatient.name} em ${dataFormatada}.`,
      patientName: targetPatient.name,
      patientPhone: targetPatient.phone || patient.phone || '',
      patientCpf: targetPatient.cpf || null,
      appointmentDate: dataShortFormatada.split(' às')[0]?.trim(),
      slotTime: dataShortFormatada.split(' às')[1]?.trim(),
      origin: 'WHATSAPP_SOFIA',
    }).catch(() => {});

    return {
      success: true,
      message: `Agendamento confirmado para ${dataFormatada}! Paciente: ${targetPatient.name}.`,
      data: {
        appointmentId: newAppointment.id,
        startTime: newStart.toISOString(),
        endTime: newEnd.toISOString(),
        patientName: targetPatient.name,
      },
    };
  } catch (error: any) {
    console.error('Erro em criarNovoAgendamento:', error);
    return {
      success: false,
      message: `Erro ao criar agendamento: ${error.message}`,
    };
  }
}

/**
 * 7. TRANSFERIR ATENDIMENTO PARA ATENDENTE HUMANO (RECEPCIONISTA)
 */
export async function transferirParaHumano(telefonePaciente: string, motivo?: string, clinicId?: string): Promise<ToolResult> {
  try {
    const patient = await findPatientByPhone(telefonePaciente, clinicId);

    if (patient) {
      await (prisma.patient as any).update({
        where: { id: patient.id },
        data: {
          humanHandoff: true,
          humanHandoffAt: new Date(),
        },
      });
      console.log(`🙋‍♂️ [Transbordo Humano] Paciente ${patient.name} (${telefonePaciente}) transferido para recepcionista. Motivo: ${motivo || 'Solicitação direta'}`);
    }

    return {
      success: true,
      message: 'Atendimento transferido com sucesso para a equipe humana da recepção.',
      data: { transferido: true, motivo },
    };
  } catch (error: any) {
    console.error('Erro em transferirParaHumano:', error);
    return {
      success: false,
      message: `Falha ao transferir para humano: ${error.message}`,
    };
  }
}

/**
 * 8. ADICIONAR PACIENTE À LISTA DE ESPERA
 */
export async function adicionarFilaEspera(
  telefonePaciente: string,
  pacienteNome: string,
  turnoPreferido?: string,
  diasPreferidos?: string,
  clinicId?: string,
  dataDesejada?: string
): Promise<ToolResult> {
  try {
    let targetClinicId = clinicId;
    if (!targetClinicId) {
      const clinic = await prisma.clinic.findFirst();
      targetClinicId = clinic?.id;
    }
    if (!targetClinicId) {
      return { success: false, message: 'Consultório não encontrado.' };
    }

    const patient = await findPatientByPhone(telefonePaciente, targetClinicId);

    const cleanPacienteNome = (pacienteNome || '').trim();
    const finalPatientName =
      cleanPacienteNome && cleanPacienteNome !== 'Paciente' && cleanPacienteNome !== 'Titular WhatsApp'
        ? cleanPacienteNome
        : patient?.name && patient.name !== 'Paciente' && patient.name !== 'Titular WhatsApp'
          ? patient.name
          : '';

    if (!finalPatientName) {
      return {
        success: false,
        message: `Para incluir na lista de espera, precisamos do nome completo do paciente e do turno preferido (Manhã, Tarde ou Qualquer).`,
        data: { needsName: true },
      };
    }

    let shift: 'Manhã' | 'Tarde' | 'Qualquer Horário' = 'Qualquer Horário';
    if (turnoPreferido?.toLowerCase().includes('manh')) shift = 'Manhã';
    else if (turnoPreferido?.toLowerCase().includes('tard')) shift = 'Tarde';

    let dataDesejadaFormatada = dataDesejada ? dataDesejada.trim() : '';
    const isoMatch = dataDesejadaFormatada.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (isoMatch) {
      dataDesejadaFormatada = `${isoMatch[3].padStart(2, '0')}/${isoMatch[2].padStart(2, '0')}/${isoMatch[1]}`;
    }

    let noteExtra = 'Adicionado pelo Secretário Virtual IA';
    if (dataDesejadaFormatada) {
      noteExtra = `Data desejada: ${dataDesejadaFormatada} | Turno: ${shift}`;
    }

    const entry = await addToWaitlist({
      patientId: patient?.id,
      patientName: finalPatientName,
      patientPhone: telefonePaciente,
      preferredShift: shift,
      preferredDays: diasPreferidos || (dataDesejadaFormatada ? `Data desejada: ${dataDesejadaFormatada}` : 'Qualquer dia útil'),
      desiredDate: dataDesejadaFormatada || undefined,
      notes: noteExtra,
    });

    const confirmComplemento = dataDesejadaFormatada
      ? ` para o período em torno de ${dataDesejadaFormatada}`
      : '';

    let clinic = clinicId ? await prisma.clinic.findUnique({ where: { id: clinicId } }) : await prisma.clinic.findFirst();
    const rawDocName = clinic?.doctorName || clinic?.name || '';
    const formattedDocName = formatDoctorHonorific(rawDocName);
    const docSpecialty = clinic?.specialty ? ` (${clinic.specialty})` : '';
    const docDisplayName = `${formattedDocName}${docSpecialty}`;

    return {
      success: true,
      message: `Você foi adicionado(a) à lista de espera prioritária do(a) ${docDisplayName} com sucesso${confirmComplemento}! Assim que o(a) ${formattedDocName} abrir novas datas para este período ou surgir uma desistência, avisaremos você com prioridade aqui no WhatsApp.`,
      data: entry,
    };
  } catch (error: any) {
    console.error('Erro em adicionarFilaEspera:', error);
    return {
      success: false,
      message: `Erro ao adicionar à lista de espera: ${error.message}`,
    };
  }
}

/**
 * 9. OBTER INFORMAÇÕES E REGRAS INSTITUCIONAIS DO CONSULTÓRIO
 */
export async function obterInformacoesClinica(clinicId?: string): Promise<ToolResult> {
  try {
    let clinic = clinicId ? await prisma.clinic.findUnique({ where: { id: clinicId } }) : await prisma.clinic.findFirst();
    if (!clinic) {
      return { success: false, message: 'Informações do consultório não localizadas.' };
    }

    const doctor = await prisma.user.findFirst({
      where: { role: 'MEDICO', status: 'ACTIVE' },
    });

    let meta: any = {};
    if (clinic.workingHours) {
      try {
        const wh = typeof clinic.workingHours === 'string' ? JSON.parse(clinic.workingHours) : clinic.workingHours;
        meta = wh?.meta || {};
      } catch (err) {}
    }

    return {
      success: true,
      message: 'Informações do consultório recuperadas com sucesso.',
      data: {
        nomeClinica: clinic.name,
        medicoNome: clinic.doctorName || clinic.name || doctor?.name || 'Dr. Renato Silva',
        especialidade: clinic.specialty || doctor?.specialty || 'Clínica Geral',
        crm: clinic.crm || doctor?.crm || 'CRM/SP 148.910',
        telefone: clinic.phone,
        email: clinic.email,
        endereco: clinic.address || 'Consultório Iterum - Atendimento presencial e telemedicina',
        googleMapsUrl: meta.googleMapsUrl || (clinic.address ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(clinic.address)}` : ''),
        wazeUrl: meta.wazeUrl || (clinic.address ? `https://waze.com/ul?q=${encodeURIComponent(clinic.address)}&navigate=yes` : ''),
        estacionamento: meta.parkingTips || 'Vagas rotativas e estacionamento conveniado nas proximidades do consultório.',
        tempoConsultaMinutos: clinic.slotDurationMinutes,
        prazoMinimoCancelamentoHoras: clinic.minCancelHours,
        valorConsulta: meta.consultationFee || 'Não informado / sob consulta',
        atendeConvenio: Boolean(meta.acceptsInsurance),
        conveniosAtendidos: meta.insurancePlans || 'Nenhum convênio cadastrado (somente particular)',
        observacoesConvenio: meta.insuranceNotes || '',
      },
    };
  } catch (error: any) {
    console.error('Erro em obterInformacoesClinica:', error);
    return {
      success: false,
      message: `Erro ao obter dados do consultório: ${error.message}`,
    };
  }
}

/**
 * 10. CONFIRMAR PRESENÇA NA CONSULTA (Lembrete de Véspera D-1)
 */
export async function confirmarPresencaConsulta(
  telefonePaciente: string,
  agendamentoId?: string,
  clinicId?: string
): Promise<ToolResult> {
  try {
    const cleanPhone = telefonePaciente.replace(/\D/g, '');
    let appointment = null;

    if (agendamentoId) {
      appointment = await prisma.appointment.findUnique({
        where: { id: agendamentoId },
        include: { patient: true, clinic: true },
      });
      if (appointment && telefonePaciente) {
        const authCheck = await isPatientOrDependentOfCaller(
          appointment.patient,
          telefonePaciente,
          undefined,
          clinicId
        );
        if (!authCheck.isAllowed) {
          return {
            success: false,
            message: 'Ação não permitida: Apenas o próprio paciente ou responsável direto podem confirmar esta consulta.',
          };
        }
      }
    } else {
      const patient = await findPatientByPhone(telefonePaciente, clinicId);

      if (patient) {
        appointment = await prisma.appointment.findFirst({
          where: {
            patientId: patient.id,
            startTime: { gte: new Date() },
            status: { in: ['AGENDADO', 'SCHEDULED'] },
          },
          orderBy: { startTime: 'asc' },
          include: { patient: true, clinic: true },
        });
      }
    }

    if (!appointment) {
      return {
        success: false,
        message: 'Nenhum agendamento futuro pendente de confirmação foi localizado para este paciente.',
      };
    }

    const updated = await prisma.appointment.update({
      where: { id: appointment.id },
      data: {
        status: 'CONFIRMADO',
        notes: appointment.notes
          ? `${appointment.notes} | Presença confirmada pelo paciente via WhatsApp`
          : 'Presença confirmada pelo paciente via WhatsApp',
      },
      include: { patient: true, clinic: true },
    });

    const dataFormatada = formatBRT(new Date(updated.startTime), true);

    // Registrar no feed de Ações da Automação
    logAutomationAction({
      type: 'CONFIRMACAO_PRESENCA',
      title: 'Presença Confirmada (Lembrete D-1)',
      description: `Paciente ${updated.patient.name} confirmou presença na consulta de ${dataFormatada} via WhatsApp.`,
      patientName: updated.patient.name,
      patientPhone: updated.patient.phone,
      patientCpf: updated.patient.cpf,
      appointmentDate: dataFormatada.split(' às')[0]?.replace('Data: ', '').trim(),
      slotTime: dataFormatada.split(' às')[1]?.trim(),
      origin: 'WHATSAPP_SOFIA',
    }).catch(() => {});

    let meta: any = {};
    try {
      if (updated.clinic.workingHours) {
        const wh = typeof updated.clinic.workingHours === 'string' ? JSON.parse(updated.clinic.workingHours) : updated.clinic.workingHours;
        meta = wh?.meta || {};
      }
    } catch (e) {}

    const clinicAddr = updated.clinic.address || 'Consultório Médico';
    const mapsUrl = meta.googleMapsUrl || (clinicAddr ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(clinicAddr)}` : '');
    const wazeUrl = meta.wazeUrl || (clinicAddr ? `https://waze.com/ul?q=${encodeURIComponent(clinicAddr)}&navigate=yes` : '');
    const parkingTips = meta.parkingTips || 'Vagas rotativas e estacionamento conveniado nas proximidades do consultório.';
    const locationCard = `\n\n📍 *Como Chegar & Localização:*\n🏢 *Endereço:* ${clinicAddr}\n🗺️ *Google Maps:* ${mapsUrl}\n🚗 *Waze:* ${wazeUrl}\n🅿️ *Estacionamento:* ${parkingTips}`;

    return {
      success: true,
      message: `Presença confirmada com sucesso para a consulta de ${updated.patient.name} em ${dataFormatada}! Agradeça com carinho e apresente o Card de Localização e Estacionamento:${locationCard}`,
      data: {
        appointmentId: updated.id,
        patientName: updated.patient.name,
        startTime: updated.startTime.toISOString(),
        status: updated.status,
      },
    };
  } catch (error: any) {
    console.error('Erro em confirmarPresencaConsulta:', error);
    return {
      success: false,
      message: `Erro ao confirmar presença: ${error.message}`,
    };
  }
}

/**
 * 11. CADASTRAR OU ATUALIZAR PACIENTE NO SISTEMA
 * Obrigatório: Nome completo e CPF antes de qualquer agendamento.
 * Realiza busca prévia por CPF no banco de dados da clínica para reutilizar cadastros existentes.
 */
export async function cadastrarPaciente({
  telefoneTitular,
  nomeCompleto,
  cpf,
  eParaOutraPessoa = false,
  nomeInterlocutor,
  telefoneProprio,
  dataNascimento,
  cep,
  clinicId,
}: {
  telefoneTitular: string;
  nomeCompleto: string;
  cpf?: string;
  eParaOutraPessoa?: boolean;
  nomeInterlocutor?: string;
  telefoneProprio?: string;
  dataNascimento?: string;
  cep?: string;
  clinicId?: string;
}): Promise<ToolResult> {
  try {
    const clinic = clinicId
      ? await prisma.clinic.findUnique({ where: { id: clinicId } })
      : await prisma.clinic.findFirst();

    if (!clinic) {
      return { success: false, message: 'Consultório não encontrado no sistema.' };
    }

    const cleanTitularPhone = telefoneTitular.replace(/\D/g, '');
    const formattedTitularPhone = cleanTitularPhone.startsWith('55')
      ? `+${cleanTitularPhone}`
      : `+55${cleanTitularPhone}`;

    const rawCpf = (cpf || '').trim();
    const cleanCpf = rawCpf.replace(/\D/g, '');
    const formattedCpf =
      cleanCpf.length === 11
        ? `${cleanCpf.slice(0, 3)}.${cleanCpf.slice(3, 6)}.${cleanCpf.slice(6, 9)}-${cleanCpf.slice(9)}`
        : rawCpf;

    // 1. Verificar se já existe paciente com este CPF cadastrado na clínica
    const existingByCpf =
      cleanCpf.length >= 11
        ? await prisma.patient.findFirst({
            where: {
              clinicId: clinic.id,
              OR: [{ cpf: cleanCpf }, { cpf: formattedCpf }],
            },
          })
        : null;

    // 2. Localizar ou registrar o paciente titular do WhatsApp
    let titular = await findPatientByPhone(telefoneTitular, clinicId);

    if (!titular) {
      titular = await prisma.patient.create({
        data: {
          clinicId: clinic.id,
          name: nomeInterlocutor?.trim() || (eParaOutraPessoa ? 'Titular WhatsApp' : nomeCompleto.trim()),
          phone: formattedTitularPhone,
          cpf: !eParaOutraPessoa && formattedCpf ? formattedCpf : null,
        },
      });
    } else if (nomeInterlocutor && nomeInterlocutor.trim()) {
      // Se informou o nome da mãe/responsável, garantir que o titular guarde o nome correto
      const cleanInterlocutor = nomeInterlocutor.trim();
      if (titular.name !== cleanInterlocutor && (titular.name === 'Paciente' || titular.name === 'Titular WhatsApp')) {
        titular = await prisma.patient.update({
          where: { id: titular.id },
          data: { name: cleanInterlocutor },
        });
      }
    }

    // Se já encontramos um paciente existente por CPF na clínica
    if (existingByCpf) {
      if (!eParaOutraPessoa && existingByCpf.id !== titular.id) {
        await prisma.patient.update({
          where: { id: titular.id },
          data: {
            name: existingByCpf.name || nomeCompleto.trim(),
            cpf: formattedCpf,
          },
        });
      }

      return {
        success: true,
        message: `✅ Cadastro do paciente ${existingByCpf.name} LOCALIZADO no sistema (CPF: ${formattedCpf})!\n⚠️ ATENÇÃO OBRIGATÓRIA PARA A SOFIA: NÃO liste outros dias e horários novamente se o paciente já havia escolhido um dia e horário na mensagem anterior! Mantenha a data e o horário que ele escolheu e responda com o resumo de confirmação (Paciente, CPF, Data e Horário) perguntando: "Posso confirmar para você?".`,
        data: {
          patientId: existingByCpf.id,
          patientName: existingByCpf.name,
          cpf: formattedCpf,
          phone: existingByCpf.phone,
          alreadyExisted: true,
        },
      };
    }

    // Proteção de segurança: se o titular já tiver nome real diferente do nome a ser cadastrado,
    // trata com segurança como outra pessoa/dependente para nunca apagar o nome do responsável!
    const titularHasRealName =
      titular.name &&
      titular.name !== 'Paciente' &&
      titular.name !== 'Titular WhatsApp';
    const isNameDifferent =
      titularHasRealName &&
      !titular.name.toLowerCase().includes(nomeCompleto.trim().toLowerCase()) &&
      !nomeCompleto.trim().toLowerCase().includes(titular.name.toLowerCase());

    const isForOtherPerson = Boolean(eParaOutraPessoa || isNameDifferent);

    // CASO 1: O titular está se cadastrando para si mesmo
    if (!isForOtherPerson) {
      const updatedTitular = await prisma.patient.update({
        where: { id: titular.id },
        data: {
          name: nomeCompleto.trim(),
          cpf: formattedCpf || titular.cpf,
          birthDate: dataNascimento ? dataNascimento.trim() : titular.birthDate,
          cep: cep ? cep.trim() : titular.cep,
        },
      });

      return {
        success: true,
        message: `✅ Cadastro de ${updatedTitular.name} salvo com sucesso no sistema (CPF: ${formattedCpf || 'Registrado'})!\n⚠️ ATENÇÃO OBRIGATÓRIA PARA A SOFIA: NÃO liste outros dias e horários novamente se o paciente já havia escolhido um dia e horário na mensagem anterior! Mantenha a data e o horário que ele escolheu e responda com o resumo de confirmação (Paciente, CPF, Data e Horário) perguntando: "Posso confirmar para você?".`,
        data: {
          patientId: updatedTitular.id,
          patientName: updatedTitular.name,
          cpf: formattedCpf,
          phone: updatedTitular.phone,
          alreadyExisted: false,
        },
      };
    }

    // CASO 2: O titular está cadastrando OUTRA pessoa (beneficiário / dependente / filho / familiar)
    const cleanNome = nomeCompleto.trim();
    let beneficiary = await prisma.patient.findFirst({
      where: {
        clinicId: clinic.id,
        name: { equals: cleanNome, mode: 'insensitive' },
      },
    });

    if (beneficiary) {
      beneficiary = await prisma.patient.update({
        where: { id: beneficiary.id },
        data: {
          cpf: formattedCpf || beneficiary.cpf,
          birthDate: dataNascimento ? dataNascimento.trim() : beneficiary.birthDate,
          cep: cep ? cep.trim() : beneficiary.cep,
        },
      });
    } else {
      let phoneToUse = telefoneProprio ? telefoneProprio.replace(/\D/g, '') : '';
      if (phoneToUse) {
        phoneToUse = phoneToUse.startsWith('55') ? `+${phoneToUse}` : `+55${phoneToUse}`;
      } else {
        const basePhone = formattedTitularPhone.split('-')[0];
        let candidatePhone = basePhone;
        let suffix = 2;
        while (await prisma.patient.findFirst({ where: { clinicId: clinic.id, phone: candidatePhone } })) {
          candidatePhone = `${basePhone}-${suffix}`;
          suffix++;
        }
        phoneToUse = candidatePhone;
      }

      const depNotes = `Cadastrado via WhatsApp por titular: ${titular.name} (${titular.phone}${titular.cpf ? ` - CPF Resp: ${titular.cpf}` : ''})${!formattedCpf ? ' [Dependente sem CPF próprio - apresentar certidão de nascimento na recepção]' : ''}`;

      beneficiary = await prisma.patient.create({
        data: {
          clinicId: clinic.id,
          name: cleanNome,
          phone: phoneToUse,
          cpf: formattedCpf || null,
          birthDate: dataNascimento ? dataNascimento.trim() : null,
          cep: cep ? cep.trim() : null,
          notes: depNotes,
        },
      });
    }

    const cpfDisplay = formattedCpf || (titular.cpf ? `Resp: ${titular.cpf}` : 'Certidão na recepção');
    const docReminder = !formattedCpf
      ? '\nℹ️ ATENÇÃO SOFIA: O dependente foi registrado sem CPF próprio. Lembre com carinho o(a) responsável de levar a certidão de nascimento ou documento com foto no dia da consulta para finalizar o cadastro na recepção.'
      : '';

    return {
      success: true,
      message: `✅ Paciente ${beneficiary.name} CADASTRADO como paciente beneficiário da consulta (CPF: ${cpfDisplay})!${docReminder}\n⚠️ ALERTA DE TRATAMENTO PARA A SOFIA: Você está conversando no WhatsApp com o(a) responsável (${titular.name || 'titular do WhatsApp'}). NUNCA passe a chamar o(a) responsável pelo nome do paciente cadastrado (${beneficiary.name}). NÃO chame criar_novo_agendamento agora! Apresente o resumo do agendamento destacando Paciente (${beneficiary.name}) e Responsável (${titular.name}), e pergunte: "Posso confirmar para você?". Aguarde a confirmação do paciente.`,
      data: {
        patientId: beneficiary.id,
        patientName: beneficiary.name,
        cpf: formattedCpf || titular.cpf || null,
        phone: beneficiary.phone,
        titularName: titular.name,
        titularPhone: titular.phone,
        alreadyExisted: false,
      },
    };
  } catch (error: any) {
    console.error('Erro em cadastrarPaciente:', error);
    return {
      success: false,
      message: `Erro ao cadastrar paciente: ${error.message}`,
    };
  }
}

/**
 * ITEM PÉTREO: Notifica o paciente via WhatsApp (pela Sofia) sempre que uma consulta for desmarcada
 * Funciona para qualquer status anterior (mesmo sem confirmação, agendado ou confirmado).
 */
export async function notifyPatientAppointmentCancelled(params: {
  appointmentId?: string;
  patientId: string;
  patientName: string;
  patientPhone: string;
  startTime: Date | string;
  clinicId?: string;
  reason?: string;
  origin?: 'PAINEL' | 'WHATSAPP_SOFIA' | 'SISTEMA_AUTO';
}): Promise<{ success: boolean; message?: string }> {
  try {
    const { patientId, patientName, patientPhone, startTime, clinicId, reason, origin = 'PAINEL' } = params;

    const cleanPhone = (patientPhone || '').split('-')[0].replace(/\D/g, '');
    if (!cleanPhone || cleanPhone.length < 10) {
      console.warn('⚠️ [Aviso Desmarcação] Telefone do paciente inválido para WhatsApp:', patientPhone);
      return { success: false, message: 'Telefone inválido' };
    }

    const clinic = clinicId
      ? await prisma.clinic.findUnique({ where: { id: clinicId } })
      : await prisma.clinic.findFirst();

    const rawDocName = clinic?.doctorName || clinic?.name || '';
    const formattedDocName = formatDoctorHonorific(rawDocName);
    const docPronoun = formattedDocName.startsWith('Dra') ? 'da' : 'do';

    const startDate = typeof startTime === 'string' ? new Date(startTime) : startTime;
    const dataFormatada = formatBRT(startDate, true);

    const rawFirstName =
      patientName && patientName !== 'Paciente' && patientName !== 'Titular WhatsApp'
        ? patientName.trim().split(/\s+/)[0]
        : '';
    const greeting = rawFirstName ? `Olá, *${rawFirstName}*! Tudo bem?` : 'Olá! Tudo bem?';

    const cancellationMessage = `${greeting} 😊

Aqui é a Sofia, secretária virtual do consultório ${docPronoun} *${formattedDocName}*.

Informamos que o seu agendamento para:
📅 *${dataFormatada}*
*FOI DESMARCADO*.

Caso deseje reagendar para outra data de sua preferência ou precise de qualquer auxílio, estou à sua inteira disposição por aqui! Basta me enviar uma mensagem. Tenha um ótimo dia! 🩺`;

    // 1. Enviar mensagem de WhatsApp diretamente para o paciente
    await sendWhatsAppMessage(patientPhone, cancellationMessage);

    // 2. Salvar no histórico de mensagens do paciente para constar na conversa
    if (clinic) {
      await prisma.message.create({
        data: {
          clinicId: clinic.id,
          patientId,
          role: 'assistant',
          content: cancellationMessage,
        },
      }).catch((e) => console.warn('Aviso ao registrar mensagem de cancelamento no banco:', e));
    }

    // 3. Registrar no log de ações de automação
    logAutomationAction({
      type: 'CANCELAMENTO',
      title: 'Aviso de Desmarcação Enviado',
      description: `Sofia avisou ${patientName} via WhatsApp sobre a desmarcação da consulta de ${dataFormatada}.`,
      patientName,
      patientPhone,
      appointmentDate: formatBRTShort(startDate).split(' às')[0]?.trim(),
      slotTime: formatBRTShort(startDate).split(' às')[1]?.trim(),
      origin,
    }).catch(() => {});

    console.log(`📢 [Aviso Desmarcação] Paciente ${patientName} (${patientPhone}) notificado com sucesso via WhatsApp pela Sofia.`);
    return { success: true };
  } catch (error: any) {
    console.error('❌ [Aviso Desmarcação] Erro ao notificar paciente sobre desmarcação:', error);
    return { success: false, message: error.message };
  }
}

/**
 * Notifica o paciente via WhatsApp (pela Sofia) quando uma consulta é agendada manualmente pelo painel.
 */
export async function notifyPatientAppointmentCreated(params: {
  appointmentId?: string;
  patientId: string;
  patientName: string;
  patientPhone: string;
  startTime: Date | string;
  clinicId?: string;
  isReturn?: boolean;
  origin?: 'PAINEL' | 'WHATSAPP_SOFIA' | 'SISTEMA_AUTO';
}): Promise<{ success: boolean; message?: string }> {
  try {
    const { patientId, patientName, patientPhone, startTime, clinicId, isReturn = false, origin = 'PAINEL' } = params;

    const cleanPhone = (patientPhone || '').split('-')[0].replace(/\D/g, '');
    if (!cleanPhone || cleanPhone.length < 10) {
      console.warn('⚠️ [Confirmação Agendamento] Telefone do paciente inválido para WhatsApp:', patientPhone);
      return { success: false, message: 'Telefone inválido' };
    }

    const clinic = clinicId
      ? await prisma.clinic.findUnique({ where: { id: clinicId } })
      : await prisma.clinic.findFirst();

    const rawDocName = clinic?.doctorName || clinic?.name || '';
    const formattedDocName = formatDoctorHonorific(rawDocName);
    const docPronoun = formattedDocName.startsWith('Dra') ? 'da' : 'do';

    const startDate = typeof startTime === 'string' ? new Date(startTime) : startTime;
    const dataFormatada = formatBRT(startDate, true);
    const shortFormatted = formatBRTShort(startDate);

    const rawFirstName =
      patientName && patientName !== 'Paciente' && patientName !== 'Titular WhatsApp'
        ? patientName.trim().split(/\s+/)[0]
        : '';
    const greeting = rawFirstName ? `Olá, *${rawFirstName}*! Tudo bem?` : 'Olá! Tudo bem?';
    const tipoLabel = isReturn ? 'Retorno' : 'Consulta (1ª Vez / Nova)';
    const addressLine = clinic?.address ? `\n📍 *Endereço:* ${clinic.address}` : '';

    const confirmationMessage = `${greeting} 😊

Aqui é a Sofia, secretária virtual do consultório ${docPronoun} *${formattedDocName}*.

Seu agendamento foi confirmado com sucesso! 🎉

📅 *Data e Horário:* ${dataFormatada}
🩺 *Tipo:* ${tipoLabel}
👤 *Paciente:* ${patientName}${addressLine}

Caso precise remarcar ou tenha qualquer dúvida, estou à sua inteira disposição por aqui! Tenha um ótimo dia! 🩺`;

    const sendRes = await sendWhatsAppMessage(cleanPhone, confirmationMessage);
    if (!sendRes.success) {
      console.warn(`⚠️ [Confirmação Agendamento] Falha no envio WhatsApp para ${cleanPhone}:`, sendRes.error);
      return { success: false, message: sendRes.error || 'Falha no envio' };
    }

    if (clinic) {
      await prisma.message.create({
        data: {
          clinicId: clinic.id,
          patientId,
          role: 'assistant',
          content: confirmationMessage,
        },
      }).catch((e) => console.warn('Aviso ao registrar mensagem de confirmação no banco:', e));
    }

    logAutomationAction({
      type: 'AGENDAMENTO',
      title: 'Confirmação de Agendamento Enviada',
      description: `Sofia enviou confirmação via WhatsApp para ${patientName} referente à consulta de ${dataFormatada}.`,
      patientName,
      patientPhone: cleanPhone,
      appointmentDate: shortFormatted.split(' às')[0]?.trim(),
      slotTime: shortFormatted.split(' às')[1]?.trim(),
      origin,
    }).catch(() => {});

    console.log(`📢 [Confirmação Agendamento] Paciente ${patientName} (${cleanPhone}) notificado com sucesso via WhatsApp pela Sofia.`);
    return { success: true };
  } catch (error: any) {
    console.error('❌ [Confirmação Agendamento] Erro ao notificar paciente sobre agendamento:', error);
    return { success: false, message: error.message };
  }
}



