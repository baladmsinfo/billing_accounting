// routes/store.routes.js

const productSvc = require('../services/productService')
const Decimal = require('decimal.js');

const checkRole = require('../utils/checkRole')
const { getAccountId } = require('../utils/defaultAccounts')

module.exports = async function (fastify) {
    const prisma = fastify.prisma;

fastify.get("/products", {
    preHandler: checkRole("ADMIN", "BRANCHADMIN"),
}, async (req, reply) => {
    try {
        const page   = Number(req.query.page  || 1)
        const take   = Number(req.query.take  || 20)
        const skip   = (page - 1) * take
        const branchId = req.query.branchId || req.body?.branchId || null

        // Branch admins MUST have a branchId
        if (!branchId) {
            return reply.code(400).send({
                statusCode: '01',
                message: 'Branch is required. Please select a branch to continue.',
            })
        }

        // Verify branch belongs to this company
        const branch = await fastify.prisma.branch.findFirst({
            where: { id: branchId, companyId: req.companyId },
            select: { id: true },
        })

        if (!branch) {
            return reply.code(404).send({
                statusCode: '02',
                message: 'Branch not found or does not belong to this company.',
            })
        }

        const [products, total] = await Promise.all([
            fastify.prisma.product.findMany({
                where:   { companyId: req.companyId },
                skip,
                take,
                include: {
                    category:    true,
                    subCategory: true,
                    images:      true,
                    items: {
                        include: {
                            taxRate:    true,
                            branchItems: {
                                where: { branchId },   // only this branch's stock row
                            },
                        },
                    },
                },
            }),
            fastify.prisma.product.count({
                where: { companyId: req.companyId },
            }),
        ])

        // Flatten each item so the frontend gets a single quantity/price/barcode
        // that already reflects the requested branch.
        const shaped = products.map(product => ({
            ...product,
            items: product.items.map(item => {
                const branchStock = item.branchItems?.[0] ?? null

                return {
                    id:        item.id,
                    sku:       item.sku,
                    variant:   item.variant,
                    price:     branchStock?.price  ?? item.price,
                    MRP:       branchStock?.mrp    ?? item.MRP,
                    barcode:   branchStock?.barcode ?? null,
                    location:  branchStock?.location ?? null,
                    quantity:  branchStock?.quantity ?? 0,   // branch-level stock
                    taxRate:   item.taxRate  ?? null,
                    taxRateId: item.taxRateId ?? null,
                    companyId: item.companyId,
                    createdAt: item.createdAt,
                    updatedAt: item.updatedAt,
                }
            }),
        }))

        return reply.code(200).send({
            statusCode: '00',
            message:    'Products fetched successfully',
            data:       shaped,
            pagination: { page, take, total },
        })

    } catch (error) {
        fastify.log.error(error)
        return reply.code(500).send({
            statusCode: '99',
            message:    'Failed to fetch products',
            error:       error.message,
        })
    }
})

    fastify.get("/product/:id", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req) => {
        return prisma.product.findUnique({
            where: { id: req.params.id },
            include: { item: true, category: true }
        });
    });


    fastify.get("/categories", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (request, reply) => {
        try {
            const page = Number(request.query.page || 1)
            const take = Number(request.query.take || 20)
            const skip = (page - 1) * take

            const categories = await fastify.prisma.category.findMany({
                where: { companyId: request.companyId, parentId: null },
                skip,
                take,
                include: { children: true }
            })

            return reply.code(200).send({
                statusCode: '00',
                message: 'Categories fetched successfully',
                data: categories
            })
        } catch (error) {
            fastify.log.error(error)
            return reply.code(500).send({
                statusCode: '99',
                message: 'Failed to fetch categories',
                error: error.message
            })
        }
    });

    fastify.post("/customer/create", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req, reply) => {
        const { name, email, phone } = req.body || {};
        if (!name?.trim()) {
            return reply.code(400).send({ statusCode: "01", message: "Customer name is required" });
        }
        // always the caller's own company — never trust a companyId from the body
        return prisma.customer.create({
            data: {
                companyId: req.companyId,
                name: name.trim(),
                email: email?.trim() || null,
                phone: phone ? String(phone).trim() : null,
            }
        });
    });

    fastify.get("/customer/search", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req) => {
        const { companyId, q } = req.query;
        return prisma.customer.findMany({
            where: {
                companyId,
                OR: [
                    { name: { contains: q, mode: "insensitive" } },
                    { phone: { contains: q } },
                    { email: { contains: q, mode: "insensitive" } }
                ]
            }
        });
    });


    // fastify.post("/cart/add", {
    //     preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    // }, async (req) => {
    //     const { companyId, customerId, itemId, quantity } = req.body;
    //     return addItemToCart(prisma, companyId, customerId, itemId, quantity);
    // });

    // fastify.put("/cart/item/:cartItemId", {
    //     preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    // }, async (req) => {
    //     const { cartItemId } = req.params;
    //     const { companyId, customerId, quantity } = req.body;
    //     return updateCartItemQuantity(prisma, companyId, customerId, cartItemId, quantity);
    // });

    // fastify.put("/cart/item/:cartItemId/increment", {
    //     preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    // }, async (req) => {
    //     const { cartItemId } = req.params;
    //     const { companyId, customerId } = req.body;
    //     return incrementCartItemQuantity(prisma, companyId, customerId, cartItemId);
    // });

    // fastify.put("/cart/item/:cartItemId/decrement", {
    //     preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    // }, async (req) => {
    //     const { cartItemId } = req.params;
    //     const { companyId, customerId } = req.body;
    //     return decrementCartItemQuantity(prisma, companyId, customerId, cartItemId);
    // });

    // fastify.delete("/cart/item/:cartItemId", {
    //     preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    // }, async (req) => {
    //     const { cartItemId } = req.params;
    //     const { companyId, customerId } = req.body;
    //     return deleteCartItem(prisma, companyId, customerId, cartItemId);
    // });

    // fastify.get("/cart/customer/:customerId", {
    //     preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    // }, async (req) => {
    //     const { customerId } = req.params;
    //     const { companyId } = req.query;
    //     return getCustomerCarts(prisma, companyId, customerId);
    // });

    // cart func

    fastify.post("/cart/initalize", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req) => {
        const cart = await prisma.cart.create({
            data: {
                companyId: req.companyId || req.user.companyId,
                status: "PENDING",
            },
            include: {
                items: true
            }
        });
        return {
            statusCode: "00",
            data: { cart },
        }
    });

    fastify.post("/cart/add", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req) => {
        const { cartId, itemId, productId } = req.body;

        const item = await prisma.item.findUnique({
            where: { id: itemId },
        });

        if (!item) {
            return {
                statusCode: "09",
                message: "Item not found"
            };
        }

        let cartItem = await prisma.cartItem.findFirst({
            where: { cartId, itemId }
        });

        if (cartItem) {
            // increment qty
            const newQty = cartItem.quantity + 1;
            const baseTotal = newQty * cartItem.price;

            await prisma.cartItem.update({
                where: { id: cartItem.id },
                data: {
                    quantity: newQty,
                    total: baseTotal,
                    taxRateId: item.taxRateId || null
                }
            });
        } else {
            // create new cart item
            await prisma.cartItem.create({
                data: {
                    cartId,
                    itemId,
                    productId,
                    quantity: 1,
                    price: item.price,
                    total: item.price,
                    taxRateId: item.taxRateId || null
                }
            });
        }

        const fullCart = await prisma.cart.findUnique({
            where: { id: cartId },
            include: {
                items: {
                    include: { taxRate: true }
                }
            }
        });

        return {
            statusCode: "00",
            message: "Item successfully added to cart",
            data: fullCart
        };
    });

    // Fetch full cart with items
    fastify.get("/cart/:cartId", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req) => {
        const { cartId } = req.params;

        const cart = await prisma.cart.findUnique({
            where: { id: cartId },
            include: {
                items: {
                    include: {
                        taxRate: true,
                        item: { include: { product: true } } // item + product details
                    }
                }
            }
        });

        if (!cart) {
            return {
                statusCode: "01",
                message: "Cart not found"
            };
        }

        return {
            statusCode: "00",
            message: "Cart fetched successfully",
            data: cart
        };
    });

    fastify.get("/cart/drafts", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req) => {
        try {
            const { companyId } = req.user;

            const draftCarts = await prisma.cart.findMany({
                where: {
                    companyId,
                    status: "DRAFT"
                },
                orderBy: { updatedAt: "desc" },
                include: {
                    customer: true,
                    items: {
                        include: {
                            item: { include: { product: true } },
                            taxRate: true
                        }
                    }
                }
            });

            return {
                statusCode: "00",
                message: "Draft carts fetched successfully",
                data: draftCarts
            };
        } catch (err) {
            return {
                statusCode: "99",
                message: "Failed to fetch draft carts",
                error: err.message
            };
        }
    });

    fastify.post("/cart/save-draft", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req) => {
        const { cartId } = req.body;

        if (!cartId) {
            return {
                statusCode: "01",
                message: "cartId is required",
            };
        }

        const cart = await prisma.cart.findUnique({ where: { id: cartId } });

        if (!cart) {
            return {
                statusCode: "01",
                message: "Cart not found",
            };
        }

        const updatedCart = await prisma.cart.update({
            where: { id: cartId },
            data: { status: "DRAFT" },
            include: {
                items: {
                    include: { taxRate: true }
                }
            }
        });

        return {
            statusCode: "00",
            message: "Cart saved as draft successfully",
            data: updatedCart,
        };
    });

    fastify.post("/cart/discard-cart", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req) => {
        const { cartId } = req.body;

        if (!cartId) {
            return {
                statusCode: "01",
                message: "cartId is required",
            };
        }

        const cart = await prisma.cart.findUnique({
            where: { id: cartId },
        });

        if (!cart) {
            return {
                statusCode: "01",
                message: "Cart not found",
            };
        }

        const discardCart = await prisma.cart.update({
            where: { id: cartId },
            data: { status: "CANCELLED" },
        });

        return {
            statusCode: "00",
            message: "Cart cancelled successfully",
            data: discardCart,
        };
    });

    // Increment quantity
    fastify.put("/cart/item/:cartItemId/increment", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req) => {
        const { cartItemId } = req.params;

        const ci = await prisma.cartItem.findUnique({ where: { id: cartItemId } });
        if (!ci) throw new Error("Cart item not found");

        return prisma.cartItem.update({
            where: { id: cartItemId },
            data: {
                quantity: ci.quantity + 1,
                total: (ci.quantity + 1) * ci.price
            }
        });
    });

    // Decrement quantity
    fastify.put("/cart/item/:cartItemId/decrement", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req) => {
        const { cartItemId } = req.params;

        const ci = await prisma.cartItem.findUnique({ where: { id: cartItemId } });
        if (!ci) throw new Error("Cart item not found");

        // if quantity is 1 → remove item
        if (ci.quantity <= 1)
            return prisma.cartItem.delete({ where: { id: cartItemId } });

        return prisma.cartItem.update({
            where: { id: cartItemId },
            data: {
                quantity: ci.quantity - 1,
                total: (ci.quantity - 1) * ci.price
            }
        });
    });

    fastify.delete("/cart/item/:cartItemId", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req) => {
        const { cartItemId } = req.params;

        const cartItem = await prisma.cartItem.findUnique({
            where: { id: cartItemId },
            select: { cartId: true }
        });

        if (!cartItem) {
            return {
                statusCode: "01",
                message: "Cart item not found"
            };
        }

        // Delete item
        await prisma.cartItem.delete({ where: { id: cartItemId } });

        // Fetch updated cart
        const updatedCart = await prisma.cart.findUnique({
            where: { id: cartItem.cartId },
            include: {
                items: {
                    include: {
                        item: { include: { product: true } }
                    }
                }
            }
        });

        return {
            statusCode: "00",
            message: "Cart item deleted successfully",
            data: updatedCart
        };
    });

    fastify.post("/cart/:cartId/finish", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req) => {
        const { cartId } = req.params;

        const cart = await prisma.cart.findUnique({
            where: { id: cartId },
        });

        if (!cart) throw new Error("Cart not found");

        await prisma.cartItem.deleteMany({ where: { cartId } });

        await prisma.cart.delete({ where: { id: cartId } });


        return {
            statusCode: "00",
            message: "Deleted Cart successfully"
        };
    });


fastify.post(
    "/checkout",
    { preHandler: checkRole("ADMIN", "BRANCHADMIN") },
    async (req, reply) => {
        const {
            cartId,
            customer,
            branchId,
            upiTransactionId
        } = req.body;
        let { paymentMethod } = req.body;

        const companyId = req.companyId || req.user.companyId;

        // ── GATEWAY UPI (BucksBox QR, see routes/upi.js) ───────────────
        // The sale is paid by a QR the server itself confirmed with BucksBox.
        // Never trust the client: the transaction must be SUCCESS, belong to
        // this company and not be attached to another sale yet.
        let upiTxn = null;
        if (upiTransactionId) {
            upiTxn = await prisma.upiTransaction.findFirst({
                where: { id: String(upiTransactionId), companyId }
            });
            if (!upiTxn) {
                return reply.code(400).send({ statusCode: "01", message: "UPI payment not found" });
            }
            if (upiTxn.invoiceId) {
                // A retried checkout (e.g. the response was lost on a bad
                // network): this payment already booked its sale - return it
                // instead of selling the cart twice.
                const booked = await prisma.invoice.findUnique({
                    where: { id: upiTxn.invoiceId },
                    include: { branch: true }
                });
                return reply.send({
                    statusCode: "00",
                    message: "Checkout already completed for this UPI payment",
                    invoiceId: booked.id,
                    invoiceNumber: booked.invoiceNumber,
                    branchId: booked.branchId,
                    branchName: booked.branch?.name,
                    customerId: booked.customerId,
                    duplicate: true
                });
            }
            if (upiTxn.status !== "SUCCESS") {
                return reply.code(400).send({
                    statusCode: "01",
                    message: `UPI payment is not confirmed (status ${upiTxn.status})`
                });
            }
            paymentMethod = "UPI";
        }
        if (!paymentMethod) paymentMethod = "cash";

        // ── BRANCH LOOKUP ──────────────────────────────────────────────
        let branch = null;

        if (branchId) {
            // If branchId is provided, use it directly
            branch = await prisma.branch.findFirst({
                where: { id: branchId, companyId }
            });

            if (!branch) {
                return reply.status(404).send({
                    error: `Branch with id "${branchId}" not found for this company`
                });
            }
        } else {
            // No branchId sent — try MAIN branch first, then fall back to any branch
            branch = await prisma.branch.findFirst({
                where: { companyId, type: "MAIN" }
            });

            if (!branch) {
                // Fallback: pick any branch for this company
                branch = await prisma.branch.findFirst({
                    where: { companyId }
                });
            }

            if (!branch) {
                return reply.status(404).send({
                    error: "No branch found for this company. Please create a branch first or pass branchId in the request."
                });
            }
        }

        try {
        return await fastify.prisma.$transaction(async (tx) => {

            // ── CART VALIDATION ────────────────────────────────────────
            const cart = await tx.cart.findUnique({
                where: { id: cartId },
                include: {
                    items: {
                        include: {
                            item: {
                                include: {
                                    taxRate: true,
                                    branchItems: {
                                        where: { branchId: branch.id }
                                    },
                                    product: true
                                }
                            }
                        }
                    }
                }
            });

            if (!cart) {
                return reply.status(404).send({ error: "Cart not found" });
            }
            if (cart.items.length === 0) {
                return reply.status(400).send({ error: "Cart is empty" });
            }

            // ── CUSTOMER ───────────────────────────────────────────────
            let customerId = null;
            const hasCustomer =
                customer?.name || customer?.mobile || customer?.email;

            if (hasCustomer) {
                let existingCustomer = null;

                if (customer.mobile) {
                    existingCustomer = await tx.customer.findFirst({
                        where: { phone: customer.mobile, companyId }
                    });
                }

                if (existingCustomer) {
                    await tx.customer.update({
                        where: { id: existingCustomer.id },
                        data: {
                            name: customer.name || existingCustomer.name,
                            email: customer.email || existingCustomer.email,
                        }
                    });
                    customerId = existingCustomer.id;
                } else {
                    const newCustomer = await tx.customer.create({
                        data: {
                            companyId,
                            name: customer.name || "Guest",
                            phone: customer.mobile || null,
                            email: customer.email || null,
                        }
                    });
                    customerId = newCustomer.id;
                }
            }

            // ── INVOICE CREATE ─────────────────────────────────────────
            const invoice = await tx.invoice.create({
                data: {
                    companyId,
                    customerId,
                    branchId: branch.id,
                    date: new Date(),
                    status: paymentMethod?.toLowerCase() === "cash" ? "PAID" : "PENDING",
                    type: "POS",
                    invoiceNumber: `INV${Date.now()}`,
                    totalAmount: 0,
                    taxAmount: 0
                }
            });

            let totalAmount = new Decimal(0);
            let totalTax = new Decimal(0);

            // ── INVOICE ITEMS / STOCK / TAX ────────────────────────────
            for (const row of cart.items) {
                const lineTotal = new Decimal(row.quantity).times(new Decimal(row.price));
                totalAmount = totalAmount.plus(lineTotal);

                let taxAmountForItem = new Decimal(0);

                if (row.item.taxRate) {
                    const rate = new Decimal(row.item.taxRate.rate).div(100);
                    taxAmountForItem = lineTotal.times(rate);
                    totalTax = totalTax.plus(taxAmountForItem);

                    await tx.invoiceTax.create({
                        data: {
                            invoiceId: invoice.id,
                            taxRateId: row.item.taxRate.id,
                            companyId,
                            invoiceType: "POS",
                            amount: parseFloat(taxAmountForItem.toFixed(2))
                        }
                    });
                }

                await tx.invoiceItem.create({
                    data: {
                        invoiceId: invoice.id,
                        itemId: row.itemId,
                        productId: row.productId,
                        quantity: row.quantity,
                        price: row.price,
                        total: parseFloat(lineTotal.toFixed(2)),
                        taxRateId: row.item.taxRate?.id ?? null
                    }
                });

                // ── STOCK CHECK via BranchItem ─────────────────────────
                const branchItem = row.item.branchItems[0];

                if (!branchItem || branchItem.quantity < row.quantity) {
                    const productName = row.item.product?.name || row.item.sku || row.itemId;
                    const available = branchItem?.quantity ?? 0;
                    const e = new Error(
                        `Insufficient stock for "${productName}" — requested: ${row.quantity}, available: ${available}`
                    );
                    e.appCode = "INSUFFICIENT_STOCK";
                    throw e;
                }

                await tx.branchItem.update({
                    where: { id: branchItem.id },
                    data: { quantity: { decrement: row.quantity } }
                });

                await tx.stockLedger.create({
                    data: {
                        companyId,
                        itemId: row.itemId,
                        branchId: branch.id,
                        type: "SALE",
                        quantity: row.quantity,
                        note: `Sale invoice ${invoice.invoiceNumber}`
                    }
                });
            }

            // ── UPDATE INVOICE TOTALS ──────────────────────────────────
            const grandTotalDue = parseFloat(totalAmount.plus(totalTax).toFixed(2));
            // Gateway UPI: PAID only when what BucksBox confirmed covers the bill.
            const upiStatus = upiTxn
                ? (upiTxn.amount + 0.01 >= grandTotalDue ? "PAID" : "PARTIAL")
                : null;
            await tx.invoice.update({
                where: { id: invoice.id },
                data: {
                    totalAmount: parseFloat(totalAmount.toFixed(2)),
                    taxAmount: parseFloat(totalTax.toFixed(2)),
                    ...(upiStatus ? { status: upiStatus } : {})
                }
            });

            // ── PAYMENT ────────────────────────────────────────────────
            if (upiTxn) {
                // Claim the confirmed QR for this invoice - exactly once, even
                // if two checkouts race with the same transaction.
                const claimed = await tx.upiTransaction.updateMany({
                    where: { id: upiTxn.id, status: "SUCCESS", invoiceId: null },
                    data: { invoiceId: invoice.id }
                });
                if (claimed.count !== 1) {
                    const e = new Error("This UPI payment is already attached to another sale");
                    e.appCode = "UPI_ALREADY_USED";
                    throw e;
                }
                if (Math.abs(upiTxn.amount - grandTotalDue) > 0.01) {
                    fastify.log.warn({ invoiceId: invoice.id, upiTxnId: upiTxn.id, paid: upiTxn.amount, due: grandTotalDue },
                        "POS checkout: UPI amount differs from the server-computed bill");
                }
                await tx.payment.create({
                    data: {
                        companyId,
                        invoiceId: invoice.id,
                        amount: upiTxn.amount,
                        method: "UPI",
                        gatewayPaymentId: upiTxn.gatewayOrderId,
                        referenceNo: upiTxn.rrn || upiTxn.transId,
                        rawResponse: upiTxn.rawResponse,
                        note: `BucksBox UPI QR${upiTxn.payerVpa ? ` from ${upiTxn.payerVpa}` : ""}`
                    }
                });
            } else {
                await tx.payment.create({
                    data: {
                        companyId,
                        invoiceId: invoice.id,
                        amount: grandTotalDue,
                        method: paymentMethod.toUpperCase()
                    }
                });
            }

            // ── JOURNAL ENTRIES ────────────────────────────────────────
            const description = `Invoice ${invoice.invoiceNumber}`;
            const grandTotal = parseFloat(totalAmount.plus(totalTax).toFixed(2));

            await tx.journalEntry.create({
                data: {
                    companyId,
                    accountId: await getAccountId(tx, companyId, "Cash"),
                    date: new Date(),
                    description,
                    debit: grandTotal,
                    credit: 0
                }
            });

            await tx.journalEntry.create({
                data: {
                    companyId,
                    accountId: await getAccountId(tx, companyId, "Sales Revenue"),
                    date: new Date(),
                    description,
                    debit: 0,
                    credit: parseFloat(totalAmount.toFixed(2))
                }
            });

            if (totalTax.gt(0)) {
                await tx.journalEntry.create({
                    data: {
                        companyId,
                        accountId: await getAccountId(tx, companyId, "Tax Payable"),
                        date: new Date(),
                        description,
                        debit: 0,
                        credit: parseFloat(totalTax.toFixed(2))
                    }
                });
            }

            // ── CLOSE CART ─────────────────────────────────────────────
            await tx.cart.update({
                where: { id: cartId },
                data: { status: "CHECKEDOUT" }
            });

            return reply.send({
                statusCode: "00",
                message: "Checkout successful",
                invoiceId: invoice.id,
                invoiceNumber: invoice.invoiceNumber,
                branchId: branch.id,
                branchName: branch.name,
                customerId
            });
        });
        } catch (err) {
            if (err.appCode === "INSUFFICIENT_STOCK") {
                return reply.code(400).send({ statusCode: "01", message: err.message });
            }
            if (err.appCode === "UPI_ALREADY_USED") {
                return reply.code(409).send({ statusCode: "01", message: err.message });
            }
            fastify.log.error(err);
            return reply.code(500).send({
                statusCode: "99",
                message: "Checkout failed",
                error: err.message
            });
        }
    }
);

    fastify.post("/pos/quick-sale", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req) => {
        const { companyId, branchId, customerId, items, paymentMethod } = req.body;


        const invoice = await prisma.invoice.create({
            data: {
                companyId,
                branchId,
                customerId,
                status: "PAID"
            }
        });

        let total = 0;

        for (const x of items) {
            const item = await prisma.item.findUnique({
                where: { id: x.itemId },
                include: { product: true }
            });
            if (!item) throw new Error("Item not found");

            const lineTotal = item.price * x.quantity;
            total += lineTotal;

            await prisma.invoiceItem.create({
                data: {
                    invoiceId: invoice.id,
                    itemId: item.id,
                    productId: item.productId,
                    quantity: x.quantity,
                    price: item.price,
                    total: lineTotal
                }
            });

            await prisma.item.update({
                where: { id: x.itemId },
                data: { stock: { decrement: x.quantity } }
            });

            await prisma.stockLedger.create({
                data: {
                    companyId,
                    branchId,
                    itemId: item.id,
                    type: "SALE",
                    quantity: x.quantity,
                    reference: invoice.id
                }
            });
        }

        await prisma.invoice.update({
            where: { id: invoice.id },
            data: { total }
        });

        await prisma.payment.create({
            data: {
                invoiceId: invoice.id,
                amount: total,
                method: paymentMethod || "CASH"
            }
        });

        return { invoiceId: invoice.id, total };
    });

    fastify.get("/invoice/:id", {
        preHandler: checkRole("ADMIN", "BRANCHADMIN"),
    }, async (req) => {
        return prisma.invoice.findUnique({
            where: { id: req.params.id },
            include: { items: true, payments: true, customer: true }
        });
    });

};
