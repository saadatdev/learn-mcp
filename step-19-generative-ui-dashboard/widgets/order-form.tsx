import { orderFormOutputSchema } from "../src/contracts/order-form";
import { OrderForm, tellModelSaved } from "./library/order-form";
import { Status, mount } from "./shared/status";
import { useToolResult } from "./shared/use-tool-result";

// The screen for open_order_form. The form itself is the library's OrderForm
// (widgets/library/order-form.tsx), shared with the dashboard's order_form
// panel; this file only connects it to the host.

function OrderFormScreen() {
  const { app, connected, connectError, state, locale } = useToolResult("Stockroom order form", orderFormOutputSchema);
  return (
    <main className="widget" aria-labelledby="title">
      <h1 id="title">New order</h1>
      <Status connected={connected} connectError={connectError} state={state} waiting="Loading your customers and products…">
        {(data) => <OrderForm app={app} data={data} locale={locale} onSaved={(order) => tellModelSaved(app, order, "the order form")} />}
      </Status>
    </main>
  );
}

mount(<OrderFormScreen />);
