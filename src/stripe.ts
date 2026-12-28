import Stripe from 'stripe';
import { query, pool } from './database.js';
import type { PoolClient } from 'pg';

const secretKey = process.env.STRIPE_SECRET_KEY;
export const stripe = secretKey ? new Stripe(secretKey) : null;
const planLookupKeys: Record<number, string> = {
  20:'nexvault_storage_20gb_monthly',30:'nexvault_storage_30gb_monthly',40:'nexvault_storage_40gb_monthly',
  50:'nexvault_storage_50gb_monthly',60:'nexvault_storage_60gb_monthly',70:'nexvault_storage_70gb_monthly',
  80:'nexvault_storage_80gb_monthly',90:'nexvault_storage_90gb_monthly',100:'nexvault_storage_100gb_monthly'
};
export async function ensureStripeTables(){
  await query(`
    CREATE TABLE IF NOT EXISTS stripe_customers(user_id TEXT PRIMARY KEY,customer_id TEXT NOT NULL UNIQUE,email TEXT,created_at BIGINT NOT NULL);
    CREATE TABLE IF NOT EXISTS stripe_subscriptions(subscription_id TEXT PRIMARY KEY,user_id TEXT NOT NULL,customer_id TEXT NOT NULL,price_id TEXT,storage_gb INTEGER NOT NULL DEFAULT 10,status TEXT NOT NULL,current_period_end BIGINT,cancel_at_period_end BOOLEAN NOT NULL DEFAULT FALSE,updated_at BIGINT NOT NULL);
    CREATE INDEX IF NOT EXISTS stripe_subscriptions_user_idx ON stripe_subscriptions(user_id,updated_at DESC);
    CREATE TABLE IF NOT EXISTS stripe_events(event_id TEXT PRIMARY KEY,event_type TEXT NOT NULL,processed_at BIGINT NOT NULL);
  `);
}
function requireStripe(){if(!stripe)throw new Error('Stripe is not configured on the NexVault API.');return stripe;}
function objectId(value:unknown):string{if(typeof value==='string')return value;if(value&&typeof value==='object'&&'id'in value)return String((value as {id:string}).id);return '';}
function planFromSubscription(subscription:any){
  const price=subscription.items?.data?.[0]?.price;
  const lookupGb=Number(String(price?.lookup_key||'').match(/storage_(\d+)gb/)?.[1]||0);
  const metadataGb=Number(price?.metadata?.storage_gb||subscription.metadata?.storage_gb||0);
  const gb=[20,30,40,50,60,70,80,90,100].includes(lookupGb)?lookupGb:metadataGb;
  return {storageGb:[20,30,40,50,60,70,80,90,100].includes(gb)?gb:10,priceId:String(price?.id||'')};
}
export async function getBillingSummary(userId:string){
  await ensureStripeTables();
  const [customer,subscription,usage]=await Promise.all([
    query('SELECT customer_id FROM stripe_customers WHERE user_id=$1 LIMIT 1',[userId]),
    query('SELECT subscription_id,status,storage_gb,current_period_end,cancel_at_period_end FROM stripe_subscriptions WHERE user_id=$1 ORDER BY updated_at DESC LIMIT 1',[userId]),
    query('SELECT COALESCE(SUM(size),0)::text AS used_bytes FROM files WHERE user_id=$1',[userId])
  ]);
  const sub=subscription.rows[0],active=Boolean(sub&&['active','trialing','past_due'].includes(String(sub.status)));
  const storageGb=active?Math.max(10,Number(sub.storage_gb)||10):10;
  return {storage_gb:storageGb,quota_bytes:storageGb*1024*1024*1024,used_bytes:Number(usage.rows[0]?.used_bytes||0),
    customer_id:customer.rows[0]?.customer_id||null,
    subscription:sub?{id:sub.subscription_id,status:sub.status,storage_gb:Number(sub.storage_gb)||10,current_period_end:sub.current_period_end===null?null:Number(sub.current_period_end),cancel_at_period_end:Boolean(sub.cancel_at_period_end)}:null};
}
export async function createStorageCheckout(userId:string,email:string|undefined,storageGb:number){
  const client=requireStripe(),lookupKey=planLookupKeys[storageGb];
  if(!lookupKey)throw new Error('Choose a storage plan from 20 GB to 100 GB.');
  await ensureStripeTables();
  const billing=await getBillingSummary(userId);
  if(billing.subscription&&['active','trialing','past_due'].includes(billing.subscription.status))throw new Error('You already have a paid storage plan. Use Manage subscription to change or cancel it.');
  let customer=billing.customer_id;
  if(!customer){
    const created=await client.customers.create({...email?{email}:{},metadata:{firebase_uid:userId,app:'nexvault'}});
    customer=created.id;
    await query('INSERT INTO stripe_customers(user_id,customer_id,email,created_at) VALUES($1,$2,$3,$4) ON CONFLICT(user_id) DO UPDATE SET customer_id=EXCLUDED.customer_id,email=EXCLUDED.email',[userId,customer,email||null,Date.now()]);
  }
  const prices=await client.prices.list({lookup_keys:[lookupKey],active:true,limit:1}),price=prices.data[0];
  if(!price)throw new Error('This storage plan is not available yet. Please try again later.');
  const session=await client.checkout.sessions.create({
    ui_mode:'embedded_page',mode:'subscription',customer,
    line_items:[{price:price.id,quantity:1}],
    return_url:'https://nexvault.cc/app.html?billing=return&session_id={CHECKOUT_SESSION_ID}',
    client_reference_id:userId,
    metadata:{firebase_uid:userId,app:'nexvault',storage_gb:String(storageGb),plan_key:'storage_'+storageGb+'gb'},
    subscription_data:{metadata:{firebase_uid:userId,app:'nexvault',storage_gb:String(storageGb),plan_key:'storage_'+storageGb+'gb'}}
  });
  if(!session.client_secret)throw new Error('Stripe did not return an embedded Checkout client secret.');
  return {client_secret:session.client_secret,session_id:session.id};
}
export async function createBillingPortal(userId:string){
  const client=requireStripe();await ensureStripeTables();
  const result=await query('SELECT customer_id FROM stripe_customers WHERE user_id=$1 LIMIT 1',[userId]),customer=result.rows[0]?.customer_id;
  if(!customer)throw new Error('No billing profile exists yet. Choose a storage plan first.');
  const session=await client.billingPortal.sessions.create({customer,return_url:'https://nexvault.cc/app.html'});
  return {url:session.url};
}
async function saveSubscription(subscription:any){
  const customer=objectId(subscription.customer);
  let userId='';
  if(customer){const owner=await query('SELECT user_id FROM stripe_customers WHERE customer_id=$1 LIMIT 1',[customer]);userId=String(owner.rows[0]?.user_id||'');}
  userId ||= String(subscription.metadata?.firebase_uid||'');
  if(!userId)throw new Error('Could not map Stripe subscription to a NexVault account.');
  const {storageGb,priceId}=planFromSubscription(subscription);
  await query(`INSERT INTO stripe_subscriptions(subscription_id,user_id,customer_id,price_id,storage_gb,status,current_period_end,cancel_at_period_end,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(subscription_id) DO UPDATE SET user_id=EXCLUDED.user_id,customer_id=EXCLUDED.customer_id,price_id=EXCLUDED.price_id,storage_gb=EXCLUDED.storage_gb,status=EXCLUDED.status,current_period_end=EXCLUDED.current_period_end,cancel_at_period_end=EXCLUDED.cancel_at_period_end,updated_at=EXCLUDED.updated_at`,
    [subscription.id,userId,customer,priceId||null,storageGb,String(subscription.status||'incomplete'),subscription.current_period_end?Number(subscription.current_period_end)*1000:null,Boolean(subscription.cancel_at_period_end),Date.now()]);
  if(customer)await query('INSERT INTO stripe_customers(user_id,customer_id,created_at) VALUES($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET customer_id=EXCLUDED.customer_id',[userId,customer,Date.now()]);
}
async function retrieveAndSaveSubscription(reference:unknown){const id=objectId(reference);if(!id)return;const sub=await requireStripe().subscriptions.retrieve(id);await saveSubscription(sub);}
export async function handleStripeWebhook(rawBody:Buffer,signature:string){
  const client=requireStripe(),secret=process.env.STRIPE_WEBHOOK_SECRET;
  if(!secret)throw new Error('STRIPE_WEBHOOK_SECRET is not configured.');
  const event=client.webhooks.constructEvent(rawBody,signature,secret);
  await ensureStripeTables();
  const prior=await query('SELECT event_id FROM stripe_events WHERE event_id=$1',[event.id]);if(prior.rowCount)return event;
  const object:any=event.data.object;
  switch(event.type){
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      if(object.subscription&&['paid','no_payment_required'].includes(String(object.payment_status||'paid')))await retrieveAndSaveSubscription(object.subscription);
      break;
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted':
      await saveSubscription(object);break;
    case 'invoice.paid':
    case 'invoice.payment_failed':
      await retrieveAndSaveSubscription(object.parent?.subscription_details?.subscription||object.subscription);break;
  }
  await query('INSERT INTO stripe_events(event_id,event_type,processed_at) VALUES($1,$2,$3) ON CONFLICT(event_id) DO NOTHING',[event.id,event.type,Date.now()]);
  return event;
}
export async function reserveStorageUpload(userId:string,size:number,insert:(client:PoolClient)=>Promise<void>){
  await ensureStripeTables();const db=await pool.connect();
  try{
    await db.query('BEGIN');await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[userId]);
    const entitlement=await getBillingSummary(userId);
    const used=await db.query('SELECT COALESCE(SUM(size),0)::text AS used_bytes FROM files WHERE user_id=$1',[userId]);
    const usedBytes=Number(used.rows[0]?.used_bytes||0);
    if(usedBytes+size>entitlement.quota_bytes){await db.query('ROLLBACK');return {ok:false,storage_gb:entitlement.storage_gb};}
    await insert(db);await db.query('COMMIT');return {ok:true,storage_gb:entitlement.storage_gb};
  }catch(error){try{await db.query('ROLLBACK');}catch{}throw error;}finally{db.release();}
}
