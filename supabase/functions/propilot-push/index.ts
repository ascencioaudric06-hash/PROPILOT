import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const APP_URL = "https://ascencioaudric06-hash.github.io/PROPILOT/";
const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

async function getSecrets() {
  const { data, error } = await supabase.rpc("propilot_get_push_secrets");
  if (error) throw error;
  return data || {};
}

async function ensurePushKeys() {
  let secrets = await getSecrets();
  if (!secrets.propilot_push_vapid_public || !secrets.propilot_push_vapid_private || !secrets.propilot_push_webhook_token) {
    const keys = webpush.generateVAPIDKeys();
    const token = `${crypto.randomUUID()}.${crypto.randomUUID()}.${crypto.randomUUID()}`;
    const { error } = await supabase.rpc("propilot_store_push_secrets", {
      p_vapid_private: keys.privateKey,
      p_vapid_public: keys.publicKey,
      p_webhook_token: token,
    });
    if (error) throw error;
    secrets = await getSecrets();
  }
  if (!secrets.propilot_push_vapid_public || !secrets.propilot_push_vapid_private || !secrets.propilot_push_webhook_token) {
    throw new Error("Configuration des notifications incomplète");
  }
  return secrets;
}

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://ascencioaudric06-hash.github.io",
  "Access-Control-Allow-Headers": "authorization, content-type, apikey",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const INTERNAL_RECIPIENTS = [
  "259b03f4-8885-400f-a71a-41826016c7b8",
  "ed5ef5ea-b4b8-43fc-b785-869ce41570fd",
];

const OWNER_ACTIONS = new Set([
  "cleaning_arrived",
  "cleaning_completed",
  "checkin_arrived",
  "checkin_completed",
  "intervention_arrived",
  "intervention_completed",
  "intervention_price_counterproposal",
  "intervention_price_agreed",
  "rate_proposal_accepted",
  "rate_proposal_rejected",
  "payment_confirmed",
]);

function ownerNotification(event: Record<string, unknown>) {
  const property = String(event.property_name || "Logement");
  const title = String(event.title || "Mise à jour");
  const amount = event.amount == null
    ? ""
    : ` · ${Number(event.amount).toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} €`;

  const messages: Record<string, { title: string; body: string; module: string }> = {
    cleaning_arrived: {
      title: "Équipe arrivée sur place",
      body: `${property} · ${title} : le ménage a commencé.`,
      module: "cleaning",
    },
    cleaning_completed: {
      title: "Ménage terminé",
      body: `${property} · ${title} : le ménage est terminé.`,
      module: "cleaning",
    },
    checkin_arrived: {
      title: "Check-in démarré",
      body: `${property} · ${title} : le check-in a commencé.`,
      module: "checkin",
    },
    checkin_completed: {
      title: "Check-in terminé",
      body: `${property} · ${title} : le check-in est terminé.`,
      module: "checkin",
    },
    intervention_arrived: {
      title: "Intervention démarrée",
      body: `${property} · ${title} : l'équipe est arrivée sur place.`,
      module: "interventions",
    },
    intervention_completed: {
      title: "Intervention terminée",
      body: `${property} · ${title} : l'intervention est terminée.`,
      module: "interventions",
    },
    intervention_price_counterproposal: {
      title: "Contre-proposition de prix",
      body: `${property} · ${title} : un nouveau montant est proposé${amount}.`,
      module: "interventions",
    },
    intervention_price_agreed: {
      title: "Prix de l'intervention validé",
      body: `${property} · ${title} : le prix est accepté par les deux parties${amount}.`,
      module: "interventions",
    },
    rate_proposal_accepted: {
      title: "Modification de tarif acceptée",
      body: `${property} · ${title} : votre proposition de tarif a été acceptée${amount}.`,
      module: "rates",
    },
    rate_proposal_rejected: {
      title: "Modification de tarif refusée",
      body: `${property} · ${title} : votre proposition de tarif n'a pas été acceptée.`,
      module: "rates",
    },
    payment_confirmed: {
      title: "Paiement confirmé",
      body: `${property} · ${title} : le virement a bien été reçu et confirmé${amount}.`,
      module: "finance",
    },
  };
  return messages[String(event.action)];
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const secrets = await ensurePushKeys();

    if (req.method === "GET") {
      return Response.json(
        { publicKey: secrets.propilot_push_vapid_public },
        { headers: corsHeaders },
      );
    }

    if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const authorization = req.headers.get("Authorization") || "";
    const bearerToken = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : authorization.trim();
    if (bearerToken && bearerToken !== secrets.propilot_push_webhook_token) {
      const { data: authData, error: authError } = await supabase.auth.getUser(bearerToken);
      if (!authError && authData.user) {
        const chatEvent = await req.json();
        if (chatEvent.action !== "chat_message" || !chatEvent.conversation_id) {
          return new Response("Invalid chat notification", { status: 400 });
        }

        const { data: conversation, error: conversationError } = await supabase
          .from("chat_conversations")
          .select("id,property_id,peer_type,provider_user_id")
          .eq("id", chatEvent.conversation_id)
          .maybeSingle();
        if (conversationError) throw conversationError;
        if (!conversation) return new Response("Conversation not found", { status: 404 });

        const { data: members, error: membersError } = await supabase
          .from("property_members")
          .select("user_id,role")
          .eq("property_id", conversation.property_id);
        if (membersError) throw membersError;
        const senderMembership = (members || []).find((member) => member.user_id === authData.user.id);
        const senderRole = senderMembership?.role || "";
        const isOwnerSide = ["owner", "manager"].includes(senderRole);
        const isOperationsSide = (senderRole === "operations" || INTERNAL_RECIPIENTS.includes(authData.user.id)) && conversation.peer_type === "operations";
        let isAssignedProvider = false;
        if (
          conversation.peer_type === "provider" &&
          senderRole !== "owner" && senderRole !== "manager" && senderRole !== "operations" &&
          conversation.provider_user_id === authData.user.id
        ) {
          const [{ data: cleaningAssignment, error: cleaningAssignmentError }, { data: interventionAssignment, error: interventionAssignmentError }] = await Promise.all([
            supabase.from("cleaning_jobs").select("id").eq("property_id", conversation.property_id).eq("assigned_to", authData.user.id).limit(1).maybeSingle(),
            supabase.from("interventions").select("id").eq("property_id", conversation.property_id).eq("assigned_to", authData.user.id).limit(1).maybeSingle(),
          ]);
          if (cleaningAssignmentError) throw cleaningAssignmentError;
          if (interventionAssignmentError) throw interventionAssignmentError;
          isAssignedProvider = !!cleaningAssignment || !!interventionAssignment;
        }
        const isProviderSide = conversation.peer_type === "provider" &&
          !["owner", "manager", "operations"].includes(senderRole) &&
          conversation.provider_user_id === authData.user.id &&
          (isAssignedProvider || !!senderMembership);
        if (!isOwnerSide && !isOperationsSide && !isProviderSide) {
          return new Response("Forbidden", { status: 403 });
        }

        let recipients: string[] = [];
        if (isOwnerSide) {
          recipients = conversation.peer_type === "operations"
            ? [...(members || []).filter((member) => member.role === "operations").map((member) => member.user_id), ...INTERNAL_RECIPIENTS]
            : [conversation.provider_user_id];
        } else if (conversation.peer_type === "operations" && isOperationsSide) {
          recipients = [
            ...(members || []).filter((member) => ["owner", "manager", "operations"].includes(member.role)).map((member) => member.user_id),
            ...INTERNAL_RECIPIENTS,
          ];
        } else {
          recipients = (members || [])
            .filter((member) => ["owner", "manager"].includes(member.role))
            .map((member) => member.user_id);
        }
        recipients = [...new Set(recipients.filter((id) => id && id !== authData.user.id))];
        if (!recipients.length) return Response.json({ ok: true, sent: 0 });

        const [{ data: latestMessage, error: messageError }, { data: property, error: propertyError }] = await Promise.all([
          supabase.from("chat_messages")
            .select("body,sender_label,sender_id")
            .eq("conversation_id", conversation.id)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle(),
          supabase.from("properties")
            .select("name")
            .eq("id", conversation.property_id)
            .maybeSingle(),
        ]);
        if (messageError) throw messageError;
        if (propertyError) throw propertyError;
        if (!latestMessage || latestMessage.sender_id !== authData.user.id) {
          return new Response("No matching message from authenticated sender", { status: 403 });
        }

        const { data: subscriptions, error: subscriptionsError } = await supabase
          .from("push_subscriptions")
          .select("id,user_id,endpoint,p256dh,auth")
          .in("user_id", recipients);
        if (subscriptionsError) throw subscriptionsError;
        if (!subscriptions?.length) return Response.json({ ok: true, sent: 0, reason: "No active subscriptions" });

        webpush.setVapidDetails(
          "https://github.com/ascencioaudric06-hash/PROPILOT",
          secrets.propilot_push_vapid_public,
          secrets.propilot_push_vapid_private,
        );
        const payload = {
          title: `Nouveau message · ${property?.name || "Logement"}`,
          body: `${latestMessage.sender_label || "Membre"} : ${String(latestMessage.body || "Photo envoyée").slice(0, 120)}`,
          data: { url: `${APP_URL}?open=messages` },
          tag: `propilot-chat-${conversation.id}`,
        };
        const results = await Promise.allSettled(subscriptions.map(async (subscription) => {
          try {
            await webpush.sendNotification({
              endpoint: subscription.endpoint,
              keys: { p256dh: subscription.p256dh, auth: subscription.auth },
            }, JSON.stringify(payload));
            return true;
          } catch (error) {
            const statusCode = (error as { statusCode?: number }).statusCode;
            if (statusCode === 404 || statusCode === 410) {
              await supabase.from("push_subscriptions").delete().eq("id", subscription.id);
            }
            throw error;
          }
        }));
        const sent = results.filter((result) => result.status === "fulfilled").length;
        const failedResults = results.filter((result) => result.status === "rejected");
        const failureStatuses = failedResults.map((result) => {
          const statusCode = (result.reason as { statusCode?: number })?.statusCode;
          return statusCode || "unknown";
        });
        console.warn("PROPILOT chat push delivery:", JSON.stringify({
          subscriptionCount: subscriptions.length,
          sent,
          failed: failedResults.length,
          failureStatuses,
        }));
        return Response.json({
          ok: true,
          sent,
          failed: failedResults.length,
          subscriptionCount: subscriptions.length,
          failureStatuses,
        });
      }
    }

    if (authorization !== `Bearer ${secrets.propilot_push_webhook_token}`) {
      return new Response("Unauthorized", { status: 401 });
    }

    const event = await req.json();
    const isPaymentReport = event.table === "service_entries" && event.action === "payment_reported";
    const isOwnerRequest = ["cleaning_jobs", "interventions"].includes(event.table) && !event.action;
    const isOwnerEvent = OWNER_ACTIONS.has(String(event.action || ""));
    if ((!isOwnerRequest && !isPaymentReport && !isOwnerEvent) || !event.record_id || !event.property_id) {
      return new Response("Invalid event", { status: 400 });
    }

    let recipients = INTERNAL_RECIPIENTS;
    let notification: { title: string; body: string; module: string };

    if (isOwnerEvent) {
      const { data: owners, error: ownerError } = await supabase
        .from("property_members")
        .select("user_id")
        .eq("property_id", event.property_id)
        .eq("role", "owner");
      if (ownerError) throw ownerError;
      recipients = [...new Set((owners || []).map((owner) => owner.user_id))];
      const message = ownerNotification(event);
      if (!message) return new Response("Unsupported owner event", { status: 400 });
      notification = message;
    } else {
      const isCleaning = event.table === "cleaning_jobs";
      const module = isPaymentReport ? "finance" : isCleaning ? "cleaning" : "interventions";
      notification = {
        title: isPaymentReport ? "Virement signalé par un propriétaire" : isCleaning ? "Nouvelle demande de ménage" : "Nouvelle intervention",
        body: `${event.property_name || "Logement"} · ${event.title || "Nouvelle demande"}`,
        module,
      };
    }

    if (!recipients.length) {
      return Response.json({ ok: true, sent: 0, reason: "No property owners or recipients" });
    }

    const { data: subscriptions, error } = await supabase
      .from("push_subscriptions")
      .select("id,user_id,endpoint,p256dh,auth")
      .in("user_id", recipients);
    if (error) throw error;
    if (!subscriptions?.length) {
      return Response.json({ ok: true, sent: 0, reason: "No active subscriptions" });
    }

    webpush.setVapidDetails(
      "https://github.com/ascencioaudric06-hash/PROPILOT",
      secrets.propilot_push_vapid_public,
      secrets.propilot_push_vapid_private,
    );

    const payload = {
      title: notification.title,
      body: notification.body,
      data: { url: `${APP_URL}?open=${notification.module}&id=${encodeURIComponent(event.record_id)}` },
      tag: `propilot-${event.table}-${event.action || "created"}-${event.record_id}`,
    };

    const results = await Promise.allSettled(subscriptions.map(async (subscription) => {
      try {
        await webpush.sendNotification({
          endpoint: subscription.endpoint,
          keys: { p256dh: subscription.p256dh, auth: subscription.auth },
        }, JSON.stringify(payload));
        return true;
      } catch (error) {
        const statusCode = (error as { statusCode?: number }).statusCode;
        if (statusCode === 404 || statusCode === 410) {
          await supabase.from("push_subscriptions").delete().eq("id", subscription.id);
        }
        throw error;
      }
    }));

    const sent = results.filter((result) => result.status === "fulfilled").length;
    return Response.json({ ok: true, sent, failed: results.length - sent });
  } catch (error) {
    console.error("PROPILOT push error:", error);
    return Response.json({ error: String(error) }, { status: 500, headers: corsHeaders });
  }
});
