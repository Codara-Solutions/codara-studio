import { createContext, useContext } from "react";
import { buildBindingTable, type BindingTable } from "./bindings";

// The effective binding table (defaults plus the user's rebinding), provided
// once by App so a control can name its command's keys without App passing a
// hint string down to it. Outside the provider the defaults apply.
const BindingTableContext = createContext<BindingTable>(buildBindingTable({}));

export const BindingTableProvider = BindingTableContext.Provider;

export function useBindingTable(): BindingTable {
  return useContext(BindingTableContext);
}
