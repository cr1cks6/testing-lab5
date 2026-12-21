import { test as standard, expect, type APIRequestContext, type APIResponse, type Locator, type Page, type Response } from '@playwright/test';

type Product = { id: string; name: string; price: number; stock: number };
type Item = { product_id: string; name: string; price: number; quantity: number; line_total: number };
type Totals = { subtotal: number; discount: number; delivery: number; total: number };
type Cart = Totals & { items: Item[]; promo_code: string };
type Order = Totals & { id: string; items: Item[]; recipient: string; address: string };
const root = '/api/v1';
const orderInput = { recipient: 'Учебный получатель', address: 'Учебный адрес, дом 1' };
const money = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB' });
const rub = (cents: number) => money.format(cents / 100);

async function json<T>(response: APIResponse | Response, status: number, label: string): Promise<T> {
  expect(response.status(), label).toBe(status);
  if (status === 204) return undefined as T;
  return response.json() as Promise<T>;
}

function calculate(products: Product[], promo: boolean): Totals {
  const subtotal = products.reduce((sum, p) => sum + p.price, 0);
  const discount = promo && subtotal >= 200_000 ? Math.floor((subtotal + 5) / 10) : 0;
  const delivery = subtotal === 0 || subtotal - discount >= 300_000 ? 0 : 30_000;
  return { subtotal, discount, delivery, total: subtotal - discount + delivery };
}

function totals(v: Totals): Totals {
  return { subtotal: v.subtotal, discount: v.discount, delivery: v.delivery, total: v.total };
}

function items(products: Product[]): Item[] {
  return products.map(p => ({ product_id: p.id, name: p.name, price: p.price, quantity: 1, line_total: p.price }))
    .sort((a, b) => a.product_id.localeCompare(b.product_id));
}

function snapshot(cart: Cart | Order) {
  return { ...totals(cart), items: [...cart.items].sort((a, b) => a.product_id.localeCompare(b.product_id)) };
}

function wait(page: Page, path: string, method = 'GET') {
  return page.waitForResponse(r => new URL(r.url()).pathname === root + path && r.request().method() === method);
}

async function signIn(page: Page, username: string, group: string) {
  await page.goto('/', { waitUntil: 'commit' });
  await page.getByLabel('ФИО', { exact: true }).fill(username);
  await page.getByLabel('Группа', { exact: true }).fill(group);
  const response = wait(page, '/auth/login', 'POST');
  await page.getByRole('button', { name: 'Войти в магазин' }).click();
  expect((await response).status(), 'Ожидается успешный вход').toBe(200);
  await expect(page.getByRole('heading', { name: 'Каталог', exact: true })).toBeVisible();
}

class Store {
  constructor(private api: APIRequestContext, private headers: Record<string,string>) {}
  async get<T>(path: string): Promise<T> { return json(await this.api.get(root + path, {headers:this.headers}), 200, path); }
  async post<T>(path: string, data: object, status = 200): Promise<T> {
    return json(await this.api.post(root + path, {headers:this.headers, data}), status, path);
  }
}

type Workspace = { store: Store; catalog: Product[]; headphones: Product; pen: Product; username: string; group: string };
const test = standard.extend<{ workspace: Workspace }>({
  workspace: async ({ request }, use) => {
    const username = process.env.STUDENT_NAME;
    const group = process.env.STUDENT_GROUP;
    if (!username || !group) throw new Error('Задайте STUDENT_NAME и STUDENT_GROUP для своего учебного пространства.');
    const data = await json<{access_token:string}>(await request.post(root + '/auth/login', {data:{username,group}}), 200, 'Подготовка сессии');
    const headers = { Authorization: 'Bearer ' + data.access_token };
    const store = new Store(request, headers);
    try {
      await store.post('/workspace/reset', {confirm:true}, 204);
      const [cart, orders, catalog] = await Promise.all([store.get<Cart>('/cart'), store.get<Order[]>('/orders'), store.get<Product[]>('/products')]);
      expect(cart.items, 'После подготовки корзина пуста').toHaveLength(0);
      expect(cart.promo_code, 'После подготовки промокода нет').toBe('');
      expect(orders, 'После подготовки история пуста').toHaveLength(0);
      const headphones = catalog.find(p => p.name === 'Наушники');
      const pen = catalog.find(p => p.name === 'Ручка');
      if (!headphones || !pen) throw new Error('В каталоге нет товаров для варианта 4.');
      await use({store,catalog,headphones,pen,username,group});
    } finally {
      await request.post(root + '/auth/logout', {headers});
    }
  },
});

async function addFromCatalog(page: Page, product: Product) {
  const card = page.getByTestId('product-' + product.id);
  await card.getByRole('link', { name: product.name, exact: true }).click();
  await expect(page.getByRole('heading', { name: product.name, exact: true })).toBeVisible();
  const added = wait(page, '/cart/items', 'POST');
  await page.getByRole('button', { name: 'Добавить в корзину' }).click();
  expect((await added).status()).toBe(200);
  await expect(page.getByRole('status').filter({hasText:product.name+' — добавлено в корзину'})).toBeVisible();
}

function summaryValue(page: Page, label: string): Locator {
  return page.locator('dl.totals > div').filter({has:page.getByText(label,{exact:true})}).locator('dd');
}

async function checkSummary(page: Page, v: Totals) {
  await expect(summaryValue(page,'Товары')).toHaveText(rub(v.subtotal));
  await expect(page.getByTestId('discount')).toHaveText('−' + rub(v.discount));
  await expect(summaryValue(page,'Доставка')).toHaveText(v.delivery ? rub(v.delivery) : 'Бесплатно');
  await expect(page.getByTestId('cart-total')).toHaveText(rub(v.total));
}

async function checkCart(page: Page, products: Product[], t: Totals) {
  await expect(page.getByTestId(/^cart-item-/)).toHaveCount(products.length);
  for (const p of products) {
    const row=page.getByTestId('cart-item-'+p.id);
    await expect(row.getByRole('heading',{name:p.name,exact:true})).toBeVisible();
    await expect(row.getByRole('spinbutton')).toHaveValue('1');
    await expect(row.locator('strong')).toHaveText(rub(p.price));
    await expect(row.getByText(/\/ шт\./)).toHaveText(rub(p.price)+' / шт.');
  }
  await checkSummary(page,t);
}

async function applyPromo(page: Page) {
  await page.getByLabel('Промокод', {exact:true}).fill('STUDENT10');
  const result = wait(page, '/cart/promo', 'POST');
  await page.getByRole('button',{name:'Применить',exact:true}).click();
  return result;
}

async function reopenCart(page: Page) {
  await page.getByRole('link',{name:'Каталог',exact:true}).click();
  await page.getByRole('link',{name:'Корзина',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Корзина',exact:true})).toBeVisible();
}

async function checkOrder(page: Page, orderId: string, products: Product[], expected: Totals) {
  await expect(page.getByRole('heading',{name:'Заказ № '+orderId.slice(0,8),exact:true})).toBeVisible();
  await expect(page.locator('.order-item')).toHaveCount(products.length);
  for(const p of products) {
    const row=page.locator('.order-item').filter({has:page.getByText(p.name,{exact:true})});
    await expect(row).toHaveCount(1);
    await expect(row.locator('p')).toHaveText('1 шт. × '+rub(p.price));
    await expect(row.locator(':scope > strong')).toHaveText(rub(p.price));
  }
  await checkSummary(page, expected);
}

function logMoney(area: string, before: Totals, after: Totals, observed: Totals, status: number) {
  console.log(area, 'порог=200000, копейки', JSON.stringify({before,expected:after,observed,status}));
}

async function localFigure(page: Page, name: string) {
  if (process.env.CI) return;
  const image = await page.locator('main').screenshot();
  await test.info().attach(name, {body:image,contentType:'image/png'});
}

test('T01 Вход и выход через форму', async ({ page, workspace }) => {
  await signIn(page, workspace.username, workspace.group);
  const profile = page.locator('a[href="/profile"]');
  await expect(profile).toBeVisible();
  // Boolean assertions keep login values out of public failure messages.
  expect((await profile.locator('strong').innerText()).trim()===workspace.username,'Имя в профиле совпадает с введённым').toBe(true);
  expect((await profile.locator('span').innerText()).trim()===workspace.group,'Группа в профиле совпадает с введённой').toBe(true);
  await page.getByRole('button',{name:'Выйти',exact:true}).click();
  await expect(page.getByRole('heading',{name:'Добро пожаловать',exact:true})).toBeVisible();
  await expect(page.getByLabel('ФИО',{exact:true})).toBeVisible();
  await expect(page.getByLabel('Группа',{exact:true})).toBeVisible();
});

test('T02 Поиск наушников по фрагменту названия', async ({ page, workspace }) => {
  const expected=workspace.catalog.filter(p=>p.name.toLocaleLowerCase('ru-RU').includes('ушн')).map(p=>'product-'+p.id).sort();
  expect(expected).toContain('product-'+workspace.headphones.id);
  await signIn(page,workspace.username,workspace.group);
  await page.getByRole('textbox',{name:'Поиск по названию'}).fill('ушн');
  const response=page.waitForResponse(r=>new URL(r.url()).pathname===root+'/products' && new URL(r.url()).searchParams.get('search')==='ушн');
  await page.getByRole('button',{name:'Найти',exact:true}).click();
  expect((await response).status()).toBe(200);
  const cards=page.getByTestId(/^product-/);
  await expect(cards).toHaveCount(expected.length);
  await expect.poll(async()=>cards.evaluateAll(es=>es.map(e=>e.getAttribute('data-testid')).sort())).toEqual(expected);
});

test('T03 Наушники ниже порога STUDENT10', async ({ page, workspace }) => {
  const goods=[workspace.headphones];
  const before=calculate(goods,false);
  const after=calculate(goods,true);
  expect(before.subtotal).toBeLessThan(200_000);
  await signIn(page,workspace.username,workspace.group);
  await addFromCatalog(page,workspace.headphones);
  await page.getByRole('link',{name:'Корзина',exact:true}).click();
  await checkCart(page,goods,before);
  await test.step('Сумма ниже порога, скидка ноль',async()=>{
    const response=await applyPromo(page);
    expect([200,400]).toContain(response.status());
    if(response.status()===200) await expect(page.getByRole('button',{name:'Удалить промокод'})).toBeVisible();
    else await expect(page.getByRole('alert')).toBeVisible();
    const current=await workspace.store.get<Cart>('/cart');
    logMoney('T03',before,after,totals(current),response.status());
    expect(snapshot(current)).toEqual({...after,items:items(goods)});
    await checkCart(page,goods,after);
    await reopenCart(page);
    await checkCart(page,goods,after);
    await localFigure(page,'T03 корзина после повторного открытия');
  });
});

test('T04 Дробное количество отклоняется с сохранением корзины', async ({ page, workspace }) => {
  const p=workspace.headphones;
  await workspace.store.post('/cart/items',{product_id:p.id,quantity:1});
  const before=await workspace.store.get<Cart>('/cart');
  const orders=await workspace.store.get<Order[]>('/orders');
  await signIn(page,workspace.username,workspace.group);
  await page.getByRole('link',{name:'Корзина',exact:true}).click();
  const row=page.getByTestId('cart-item-'+p.id);
  const quantity=row.getByRole('spinbutton');
  await expect(quantity).toHaveValue('1');
  await quantity.fill('1.5');
  await expect(quantity).toHaveValue('1.5');
  const intercepted: number[]=[];
  let submitted = false;
  page.on('request',r=>{
    if(new URL(r.url()).pathname===root+'/cart/items/'+p.id && r.method()==='PATCH') submitted = true;
  });
  page.on('response',r=>{
    if(new URL(r.url()).pathname===root+'/cart/items/'+p.id && r.request().method()==='PATCH') intercepted.push(r.status());
  });
  await row.getByRole('button',{name:'Обновить',exact:true}).click();
  const invalid = await quantity.evaluate(e=>(e as HTMLInputElement).validity.stepMismatch);
  if (invalid) {
    await expect(quantity).toBeFocused();
    expect(submitted).toBe(false);
    console.log('T04: форма отклонила 1,5, stepMismatch=true');
    await localFigure(page,'T04 дробное количество в поле корзины');
  } else {
    await expect.poll(()=>intercepted.length).toBeGreaterThan(0);
    expect(intercepted[0]).toBeGreaterThanOrEqual(400);
  }
  expect(await workspace.store.get<Cart>('/cart')).toEqual(before);
  expect(await workspace.store.get<Order[]>('/orders')).toEqual(orders);
  await reopenCart(page);
  await checkCart(page,[p],calculate([p],false));
});

test('T05 Покупка наушников и ручки с промокодом', async ({ page, workspace }) => {
  const goods=[workspace.headphones,workspace.pen];
  const before=calculate(goods,false);
  const after=calculate(goods,true);
  expect(before.subtotal).toBeGreaterThan(200_000);
  await signIn(page,workspace.username,workspace.group);
  await addFromCatalog(page,workspace.headphones);
  await page.getByRole('link',{name:'Корзина',exact:true}).click();
  await checkCart(page,[workspace.headphones],calculate([workspace.headphones],false));
  await page.getByRole('link',{name:'Каталог',exact:true}).click();
  await addFromCatalog(page,workspace.pen);
  await page.getByRole('link',{name:'Корзина',exact:true}).click();
  await checkCart(page,goods,before);
  await test.step('Сумма выше порога, скидка 10 процентов',async()=>{
    const response=await applyPromo(page);
    expect(response.status()).toBe(200);
    const saved=await workspace.store.get<Cart>('/cart');
    logMoney('T05',before,after,totals(saved),response.status());
    expect(snapshot(saved)).toEqual({...after,items:items(goods)});
    await checkCart(page,goods,after);
    await localFigure(page,'T05 состав корзины и скидка');
  });
  await page.getByLabel('Имя получателя').fill(orderInput.recipient);
  await page.getByLabel('Адрес доставки').fill(orderInput.address);
  const created=wait(page,'/orders','POST');
  await page.getByRole('button',{name:'Оформить заказ'}).click();
  const order=await json<Order>(await created,201,'Оформление заказа');
  expect(Boolean(order.id)).toBe(true);
  await expect(page).toHaveURL(new RegExp('/orders/'+order.id+'$'));
  await checkOrder(page,order.id,goods,after);
  expect(snapshot(await workspace.store.get<Order>('/orders/'+order.id))).toEqual({...after,items:items(goods)});
  expect((await workspace.store.get<Order[]>('/orders')).some(x=>x.id===order.id)).toBe(true);
  expect((await workspace.store.get<Cart>('/cart')).items).toEqual([]);
  await page.getByRole('link',{name:'Корзина',exact:true}).click();
  await expect(page.getByRole('heading',{name:'В корзине пока пусто'})).toBeVisible();
});

test('T06 История и детали независимо созданного заказа', async ({ page, workspace }) => {
  const goods=[workspace.headphones,workspace.pen];
  const expected=calculate(goods,true);
  for(const p of goods) await workspace.store.post('/cart/items',{product_id:p.id,quantity:1});
  await workspace.store.post('/cart/promo',{code:'STUDENT10'});
  const current=await workspace.store.post<Order>('/orders',orderInput,201);
  expect(Boolean(current.id)).toBe(true);
  await signIn(page,workspace.username,workspace.group);
  await page.getByRole('link',{name:'Мои заказы',exact:true}).click();
  const entry=page.locator('a').and(page.locator('[href="/orders/'+current.id+'"]'));
  await expect(entry).toHaveCount(1);
  await expect(entry.locator('strong')).toHaveText(rub(expected.total));
  const historyTotal=await entry.locator('strong').innerText();
  await entry.click();
  await checkOrder(page,current.id,goods,expected);
  await expect(page.getByTestId('cart-total')).toHaveText(historyTotal);
  await expect(summaryValue(page,'Доставка')).toHaveText(rub(expected.delivery));
  const stored=await workspace.store.get<Order>('/orders/'+current.id);
  expect(snapshot(stored)).toEqual({...expected,items:items(goods)});
});
