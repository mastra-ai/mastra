import { createContext, useContext } from 'react';

/** Whether the dialog is adding the item: the parts the host slots in (the picker) hold still meanwhile. */
export const AddDatasetItemPendingContext = createContext(false);

export const useAddDatasetItemPending = () => useContext(AddDatasetItemPendingContext);
